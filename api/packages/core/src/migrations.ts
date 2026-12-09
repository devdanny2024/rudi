import type { Migration } from "./db.js";

export const coreMigrations: Migration[] = [
  {
    id: "core_001_base",
    sql: `
      create table users (
        id text primary key,
        email text not null unique collate nocase,
        name text not null,
        phone text,
        password_hash text not null,
        role text not null default 'user',
        status text not null default 'active',
        email_verified_at integer,
        totp_secret text,
        totp_enabled integer not null default 0,
        failed_logins integer not null default 0,
        locked_until integer,
        created_at integer not null,
        last_login_at integer
      );
      create table sessions (
        token_hash text primary key,
        user_id text not null references users(id) on delete cascade,
        created_at integer not null,
        expires_at integer not null,
        last_used_at integer,
        user_agent text,
        ip text
      );
      create index sessions_user on sessions(user_id);
      create table auth_codes (
        id text primary key,
        user_id text not null references users(id) on delete cascade,
        purpose text not null,
        code_hash text not null,
        attempts integer not null default 0,
        expires_at integer not null,
        used_at integer,
        created_at integer not null
      );
      create index auth_codes_user on auth_codes(user_id, purpose);
      create table audit_log (
        id integer primary key autoincrement,
        at integer not null,
        actor text,
        action text not null,
        target text,
        meta text
      );
      create table notifications (
        id text primary key,
        user_id text not null references users(id) on delete cascade,
        kind text not null,
        title text not null,
        body text,
        data text,
        read_at integer,
        created_at integer not null
      );
      create index notifications_user on notifications(user_id, created_at desc);

      create table ledger_accounts (
        id integer primary key autoincrement,
        key text not null unique,
        asset text not null,
        balance integer not null default 0,
        allow_negative integer not null default 0,
        check (allow_negative = 1 or balance >= 0)
      );
      create table ledger_txns (
        id integer primary key autoincrement,
        ref text not null unique,
        kind text not null,
        at integer not null,
        meta text
      );
      create table ledger_entries (
        id integer primary key autoincrement,
        txn_id integer not null references ledger_txns(id),
        account_id integer not null references ledger_accounts(id),
        delta integer not null
      );
      create index ledger_entries_account on ledger_entries(account_id, id);

      create table topups (
        id text primary key,
        user_id text not null references users(id),
        tx_ref text not null unique,
        amount integer not null,
        status text not null default 'pending',
        provider text not null,
        provider_ref text,
        purpose text not null default 'wallet',
        order_id text,
        created_at integer not null,
        settled_at integer
      );
      create index topups_user on topups(user_id, created_at desc);

      create table bank_accounts (
        id text primary key,
        user_id text not null references users(id),
        bank_code text not null,
        bank_name text not null,
        account_number text not null,
        account_name text not null,
        name_match integer not null default 0,
        created_at integer not null,
        unique (user_id, bank_code, account_number)
      );
      create table withdrawals (
        id text primary key,
        user_id text not null references users(id),
        amount integer not null,
        bank_account_id text not null references bank_accounts(id),
        status text not null default 'pending',
        reviewed_by text,
        reviewed_at integer,
        note text,
        payout_ref text,
        created_at integer not null
      );
      create index withdrawals_status on withdrawals(status, created_at);
    `,
  },
  {
    id: "core_002_withdrawal_fee",
    sql: `alter table withdrawals add column fee integer not null default 0;`,
  },
];
