import type { Migration } from "@platform/core";

export const growthMigrations: Migration[] = [
  {
    id: "rudi_g_001_base",
    sql: `
      -- segment: hosts | developers | partners
      -- status: new | contacted | replied | interested | waitlisted | customer | not_interested | unsubscribed | bounced
      create table growth_leads (
        id text primary key,
        code text not null unique,
        segment text not null,
        name text,
        company text,
        role text,
        email text collate nocase,
        phone text,
        city text,
        source_url text,
        found_at text,
        notes text,
        status text not null default 'new',
        assigned_to text,
        created_at integer not null,
        updated_at integer not null
      );
      create unique index growth_leads_email on growth_leads(email) where email is not null;
      create index growth_leads_phone on growth_leads(phone);
      create index growth_leads_filter on growth_leads(segment, status);

      -- channel: email | call | whatsapp
      -- outcome: sent | no_answer | replied | interested | not_interested | bounced | unsubscribed
      create table growth_touches (
        id text primary key,
        lead_id text not null references growth_leads(id) on delete cascade,
        channel text not null,
        by_user text,
        outcome text not null,
        note text,
        next_follow_up integer,
        at integer not null
      );
      create index growth_touches_lead on growth_touches(lead_id, at desc);
      create index growth_touches_at on growth_touches(at);
      create index growth_touches_follow on growth_touches(next_follow_up);

      create table growth_templates (
        id text primary key,
        name text not null,
        subject text not null,
        body text not null,
        created_at integer not null,
        updated_at integer not null
      );
      create table growth_sequences (
        id text primary key,
        name text not null,
        active integer not null default 1,
        created_at integer not null
      );
      create table growth_sequence_steps (
        id integer primary key autoincrement,
        sequence_id text not null references growth_sequences(id) on delete cascade,
        step_no integer not null,
        day_offset integer not null,
        template_id text not null references growth_templates(id),
        unique (sequence_id, step_no)
      );
      -- status: active | done | stopped
      create table growth_enrolments (
        id text primary key,
        sequence_id text not null references growth_sequences(id) on delete cascade,
        lead_id text not null references growth_leads(id) on delete cascade,
        started_at integer not null,
        status text not null default 'active',
        unique (sequence_id, lead_id)
      );
      -- status: queued | sent | failed | skipped | cancelled
      create table growth_outbox (
        id text primary key,
        lead_id text references growth_leads(id) on delete set null,
        enrolment_id text references growth_enrolments(id) on delete set null,
        step_no integer,
        template_id text,
        to_email text not null collate nocase,
        subject text not null,
        body text not null,
        status text not null default 'queued',
        provider text,
        error text,
        scheduled_at integer not null,
        sent_at integer,
        created_at integer not null
      );
      create index growth_outbox_status on growth_outbox(status, scheduled_at);
      create unique index growth_outbox_step on growth_outbox(enrolment_id, step_no) where enrolment_id is not null;

      -- Opt-outs and bounces. Nothing in this table is ever emailed again.
      create table growth_suppressions (
        email text primary key collate nocase,
        reason text not null,
        source text,
        at integer not null
      );

      -- source: site | cold_email | call | referral | social
      create table growth_waitlist (
        id text primary key,
        email text not null unique collate nocase,
        first_name text,
        seg text,
        source text not null default 'site',
        ref text,
        lead_id text references growth_leads(id) on delete set null,
        signed_up_at integer not null,
        imported_at integer not null
      );
      create index growth_waitlist_source on growth_waitlist(source);

      -- amount_kobo: NGN kobo as integer. offer: connect | starter_kit | properties. kind: setup_fee | monthly | hardware
      create table growth_revenue (
        id text primary key,
        amount_kobo integer not null check (amount_kobo > 0),
        customer text not null,
        offer text not null,
        kind text not null,
        lead_id text references growth_leads(id) on delete set null,
        on_date text not null,
        note text,
        created_by text,
        created_at integer not null
      );
      create index growth_revenue_date on growth_revenue(on_date);
    `,
  },
  {
    id: "rudi_g_002_country",
    sql: `
      -- country: Nigeria | Ghana | Rwanda | South Africa
      alter table growth_leads add column country text not null default 'Nigeria';
      create index growth_leads_country on growth_leads(country, segment);
    `,
  },
  {
    id: "rudi_g_003_daily",
    sql: `
      -- found_on: the day (Lagos, YYYY-MM-DD) the lead finder found this lead
      alter table growth_leads add column found_on text;
      update growth_leads set found_on = date(created_at / 1000 + 3600, 'unixepoch') where found_on is null;
      create index growth_leads_found on growth_leads(found_on, country);
      -- A sequence with auto_segments set takes new leads of those segments automatically ('*' for all), once sending is switched on.
      alter table growth_sequences add column auto_segments text;
      create table growth_state (key text primary key, value text not null);
    `,
  },
  {
    id: "rudi_g_004_inbound",
    sql: `
      alter table growth_outbox add column message_id text;
      create index growth_outbox_mid on growth_outbox(message_id);
      -- Every inbound message the IMAP watcher has handled (read only: nothing is deleted or moved in the mailbox).
      -- kind: reply | auto_reply | bounce | unsubscribe | soft_bounce | unmatched
      create table growth_inbound (
        message_id text primary key,
        kind text not null,
        lead_id text references growth_leads(id) on delete set null,
        from_addr text,
        subject text,
        at integer not null
      );
    `,
  },
];
