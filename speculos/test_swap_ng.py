"""Device test: a qstate swap payload goes through Ledger's Exchange app on Speculos, end to end.

What Ledger Wallet does for a native swap provider, with our backend in the provider's seat:
  START_NEW_TRANSACTION (SWAP_NG, floating rate) -> the device's nonce
  SET_PARTNER_KEY / CHECK_PARTNER   our secp256k1 public key, certified by Ledger's test CAL key
  /swap/float                       our real handler (scripts/make-payload.mjs) signs the protobuf payload
  PROCESS_TRANSACTION_RESPONSE / CHECK_TRANSACTION_SIGNATURE   the Exchange app parses and verifies it
  CHECK_PAYOUT_ADDRESS / CHECK_REFUND_ADDRESS                  the Ethereum app confirms both addresses are the user's
  PROMPT_UI_DISPLAY                 the review screens (saved as snapshots), accepted
  START_SIGNING_TRANSACTION         the Ethereum app signs the payin transfer to the deposit address

Inputs (env): EXCHANGE_ELF (Exchange app built with test keys), ETHEREUM_ELF (Ethereum app), DEVICE (default nanosp).
"""
import json
import os
import subprocess
from base64 import urlsafe_b64decode
from pathlib import Path

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from ledgered.devices import Devices
from ragger.backend import SpeculosBackend
from ragger.navigator import NanoNavigator, TouchNavigator
from ragger.utils import prefix_with_len

from ledger_app_clients.exchange.client import ExchangeClient, Rate, SubCommand
from ledger_app_clients.exchange.signing_authority import LEDGER_SIGNER
from ledger_app_clients.exchange.ethereum import ETH_CONF, ETH_PACKED_DERIVATION_PATH, ETH_PATH, create_currency_config, get_sub_config
from ledger_app_clients.exchange.navigation_helper import ExchangeNavigationHelper
from ledger_app_clients.exchange import cal_helper
from ledger_app_clients.ethereum.client import EthAppClient
from ledger_app_clients.ethereum import response_parser as eth_response
from ledger_app_clients.ethereum.utils import recover_transaction

ROOT = Path(__file__).resolve().parent.parent
SNAPSHOTS = Path(os.environ.get("SNAPSHOTS_DIR", ROOT / "speculos" / "snapshots"))

# Speculos' default seed: m/44'/60'/0'/0/0
USER = "0xDad77910DbDFdE764fC21FCD4E74D71bBACA6D8D"
# A Relay deposit address returned by api.relay.link for an ETH -> USDC quote on 2026-12-07
PAYIN = "0x1e3C42114FC79D2E1Cb7E78334e9Eb47Cd5922C1"
SEND_WEI = 100_000_000_000_000_000  # 0.1 ETH
GET_USDC = "290123456"  # 290.123456 USDC
FEES = 21_000  # gas 21000 at 1 wei, matching the payin transaction below

USDC_CONF = create_currency_config("USDC", "Ethereum", get_sub_config("USDC", 6, 1, "ETH", 18))


def partner_key():
    priv = ec.generate_private_key(ec.SECP256K1())
    d = priv.private_numbers().private_value.to_bytes(32, "big").hex()
    pub = priv.public_key().public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)
    return d, pub


def make_payload(nonce_hex: str, key_hex: str) -> dict:
    body = {
        "amount": "0.1", "currencyFrom": "ethereum", "currencyTo": "ethereum/erc20/usd__coin",
        "refundAddress": USER, "payoutAddress": USER,
        "payloadCurrencyFrom": "ETH", "payloadCurrencyTo": "USDC", "nonce": nonce_hex,
    }
    out = subprocess.run(
        ["node", str(ROOT / "scripts" / "make-payload.mjs"), json.dumps(body), PAYIN, GET_USDC],
        env={**os.environ, "LEDGER_SWAP_TEST_PRIVATE_KEY": key_hex}, capture_output=True, text=True, check=True, cwd=ROOT,
    )
    return json.loads(out.stdout)


def b64url(s: str) -> bytes:
    return urlsafe_b64decode(s + "=" * (-len(s) % 4))


def test_qstate_swap_ng_on_exchange_app():
    device = Devices.get_by_name(os.environ.get("DEVICE", "nanosp"))
    backend = SpeculosBackend(Path(os.environ["EXCHANGE_ELF"]), device=device, args=[f"-lEthereum:{os.environ['ETHEREUM_ELF']}"])
    with backend:
        navigator = (NanoNavigator if device.is_nano else TouchNavigator)(backend, device, True)
        nav = ExchangeNavigationHelper(backend=backend, navigator=navigator, snapshots_path=SNAPSHOTS, test_name="qstate_eth_to_usdc")

        ex = ExchangeClient(backend, Rate.FLOATING, SubCommand.SWAP_NG)
        nonce = bytes(ex.init_transaction().data)
        assert len(nonce) == 32

        key_hex, pub = partner_key()
        credentials = prefix_with_len(b"qstate") + b"\x00" + pub  # name, curve 0x00 = secp256k1, uncompressed key
        ex.set_partner_key(credentials)
        ex.check_partner_key(LEDGER_SIGNER.sign(credentials))

        resp = make_payload(nonce.hex(), key_hex)
        assert resp["publicKey"] == pub.hex(), "make-payload signed with a different key"
        assert resp["payinAddress"] == PAYIN
        payload = resp["providerSig"]["payload"].encode("ascii")
        signature = b64url(resp["providerSig"]["signature"])
        assert len(signature) == 64

        fees = FEES.to_bytes((FEES.bit_length() + 7) // 8, "big")
        # format 0x01 = base64url payload, 2-byte length; then the fee
        ex.process_transaction(b"\x01" + len(payload).to_bytes(2, "big") + payload + prefix_with_len(fees))
        # 0x01 = signed over "." + payload, 0x01 = (r, s) encoding
        ex.check_transaction_signature(b"\x01\x01" + signature)

        to_conf = cal_helper.CurrencyConfiguration(ticker="USDC", conf=USDC_CONF, packed_derivation_path=ETH_PACKED_DERIVATION_PATH)
        from_conf = cal_helper.CurrencyConfiguration(ticker="ETH", conf=ETH_CONF, packed_derivation_path=ETH_PACKED_DERIVATION_PATH)
        ex.check_payout_address(to_conf.get_conf_for_ticker())
        ex.check_refund_address_no_display(from_conf.get_conf_for_ticker())

        with ex.prompt_ui_display():
            nav.simple_accept()
        nav.wait_for_exchange_spinner()

        ex.start_signing_transaction()
        nav.wait_for_library_spinner()

        eth = EthAppClient(backend)
        tx = {"nonce": 0, "gasPrice": 1, "gas": FEES, "to": PAYIN, "value": SEND_WEI, "chainId": 1}
        with eth.sign(bip32_path=ETH_PATH, tx_params=tx):
            pass
        vrs = eth_response.signature(eth.response().data)
        signer = "0x" + recover_transaction(tx, vrs).hex()
        assert signer.lower() == USER.lower(), f"payin transaction signed by {signer}"
        print(f"OK: Exchange app verified the qstate payload; Ethereum app signed 0.1 ETH to {PAYIN} as {signer}")
