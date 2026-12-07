// Exchange records for status pages and partner reporting, in the qstate swap rail's Postgres (Neon) database
// (QSWAP_DATABASE_URL). No funds or keys are stored: an exchange is the deposit address the rail created, the assets,
// amounts and addresses the order named, and the latest status read back from the rail.
// Without a database URL the API still quotes, creates and reports status (from the rail); only reporting needs it.

let sqlFn = null;
let ready = null;

async function sql() {
  if (!sqlFn) {
    const url = process.env.QSWAP_DATABASE_URL || process.env.QSWAP_POSTGRES_URL;
    if (!url) return null;
    const { neon } = await import("@neondatabase/serverless");
    sqlFn = neon(url);
  }
  if (!ready) {
    const q = sqlFn;
    ready = (async () => {
      await q`create table if not exists qswap_exchange (
        id text primary key,
        request_id text not null,
        partner text,
        external_id text,
        type text not null,
        from_id text not null,
        to_id text not null,
        amount_from text,
        amount_to text,
        amount_to_min text,
        payin_address text not null,
        payout_address text not null,
        refund_address text not null,
        status text not null default 'waiting',
        amount_from_actual text,
        amount_to_actual text,
        payin_hash text,
        payout_hash text,
        refund_hash text,
        created_at timestamptz not null default now(),
        updated_at timestamptz not null default now(),
        finished_at timestamptz)`;
      await q`create index if not exists qswap_exchange_partner on qswap_exchange (partner, created_at)`;
      await q`create index if not exists qswap_exchange_request on qswap_exchange (request_id)`;
    })().catch((e) => { ready = null; throw e; });
  }
  await ready;
  return sqlFn;
}

const COLS = ["status", "amount_from_actual", "amount_to_actual", "payin_hash", "payout_hash", "refund_hash", "finished_at"];

export const neonStore = {
  async configured() { return Boolean(process.env.QSWAP_DATABASE_URL || process.env.QSWAP_POSTGRES_URL); },
  async insert(r) {
    const q = await sql();
    if (!q) return false;
    await q`insert into qswap_exchange (id, request_id, partner, external_id, type, from_id, to_id, amount_from, amount_to, amount_to_min, payin_address, payout_address, refund_address, created_at)
      values (${r.id}, ${r.request_id}, ${r.partner}, ${r.external_id}, ${r.type}, ${r.from_id}, ${r.to_id}, ${r.amount_from}, ${r.amount_to}, ${r.amount_to_min}, ${r.payin_address}, ${r.payout_address}, ${r.refund_address}, ${r.created_at})
      on conflict (id) do nothing`;
    return true;
  },
  async get(id) {
    const q = await sql();
    if (!q) return null;
    return (await q`select * from qswap_exchange where id = ${id}`)[0] ?? null;
  },
  async update(id, f) {
    const q = await sql();
    if (!q) return;
    const v = Object.fromEntries(COLS.map((c) => [c, f[c] ?? null]));
    await q`update qswap_exchange set status = ${v.status}, amount_from_actual = coalesce(${v.amount_from_actual}, amount_from_actual),
      amount_to_actual = coalesce(${v.amount_to_actual}, amount_to_actual), payin_hash = coalesce(${v.payin_hash}, payin_hash),
      payout_hash = coalesce(${v.payout_hash}, payout_hash), refund_hash = coalesce(${v.refund_hash}, refund_hash),
      finished_at = coalesce(finished_at, ${v.finished_at}), updated_at = now() where id = ${id}`;
  },
  async list(partner, start, end, limit, offset) {
    const q = await sql();
    if (!q) return null;
    const rows = await q`select * from qswap_exchange where partner = ${partner} and created_at >= ${start} and created_at < ${end}
      order by created_at asc, id asc limit ${limit} offset ${offset}`;
    const total = (await q`select count(*)::int as n from qswap_exchange where partner = ${partner} and created_at >= ${start} and created_at < ${end}`)[0].n;
    return { rows, total };
  },
};

/** In-memory store with the same interface (tests). */
export function memoryStore() {
  const rows = new Map();
  return {
    rows,
    async configured() { return true; },
    async insert(r) { if (!rows.has(r.id)) rows.set(r.id, { status: "waiting", ...r, updated_at: r.created_at, finished_at: null }); return true; },
    async get(id) { return rows.get(id) ?? null; },
    async update(id, f) {
      const r = rows.get(id);
      if (!r) return;
      for (const c of COLS) if (f[c] != null && (c !== "finished_at" || !r.finished_at)) r[c] = f[c];
      r.status = f.status;
    },
    async list(partner, start, end, limit, offset) {
      const all = [...rows.values()].filter((r) => r.partner === partner && new Date(r.created_at) >= start && new Date(r.created_at) < end)
        .sort((a, b) => new Date(a.created_at) - new Date(b.created_at) || a.id.localeCompare(b.id));
      return { rows: all.slice(offset, offset + limit), total: all.length };
    },
  };
}
