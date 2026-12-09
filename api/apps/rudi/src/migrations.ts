import type { Migration } from "@platform/core";

export const rudiMigrations: Migration[] = [
  {
    id: "rudi_001_base",
    sql: `
      -- A home is anything Rudi controls: a family home, or one short-let unit (kind = 'unit').
      create table homes (
        id text primary key,
        owner_id text not null references users(id),
        name text not null,
        kind text not null default 'home',
        address text,
        timezone text not null default 'Africa/Lagos',
        plan text not null default 'pilot',
        monthly_credits integer not null default 0,
        credits_reset_at integer,
        created_at integer not null
      );
      create index homes_owner on homes(owner_id);
      create table home_members (
        home_id text not null references homes(id) on delete cascade,
        user_id text not null references users(id) on delete cascade,
        role text not null default 'member',
        created_at integer not null,
        primary key (home_id, user_id)
      );
      create table rooms (
        id text primary key,
        home_id text not null references homes(id) on delete cascade,
        name text not null,
        sort integer not null default 0
      );
      create index rooms_home on rooms(home_id);
      -- kind: light | dimmer | switch | plug | ac | fan | tv | lock | alarm | gate | curtain | camera | sensor
      -- provider: sim (Rudi's virtual home) | hub (Rudi Local / Home Assistant) | tuya (Tuya Cloud)
      create table devices (
        id text primary key,
        home_id text not null references homes(id) on delete cascade,
        room_id text references rooms(id) on delete set null,
        name text not null,
        kind text not null,
        provider text not null,
        provider_ref text,
        aliases text not null default '[]',
        state text not null default '{}',
        online integer not null default 1,
        enabled integer not null default 1,
        updated_at integer not null
      );
      create index devices_home on devices(home_id);
      create unique index devices_ref on devices(home_id, provider, provider_ref);
      create table hubs (
        id text primary key,
        home_id text not null unique references homes(id) on delete cascade,
        token_hash text not null unique,
        name text not null default 'Rudi Local',
        info text,
        last_seen_at integer,
        created_at integer not null
      );
      create table tuya_links (
        home_id text primary key references homes(id) on delete cascade,
        tuya_uid text not null,
        created_at integer not null
      );

      -- Everything said to and by Rudi, per home. actor: usr_x | guest:bkg_x | cleaner:cln_x | rudi
      create table messages (
        id integer primary key autoincrement,
        home_id text not null references homes(id) on delete cascade,
        actor text not null,
        channel text not null,
        direction text not null,
        text text not null,
        at integer not null
      );
      create index messages_home on messages(home_id, id);
      -- High-risk actions (locks, gates, alarms) wait here for a "yes".
      create table pending_actions (
        id text primary key,
        home_id text not null references homes(id) on delete cascade,
        actor text not null,
        actions text not null,
        prompt text not null,
        status text not null default 'waiting',
        expires_at integer not null,
        created_at integer not null
      );
      create index pending_actor on pending_actions(actor, status);
      create table usage (
        id integer primary key autoincrement,
        home_id text not null,
        actor text not null,
        engine text not null,
        model text,
        input_tokens integer not null default 0,
        output_tokens integer not null default 0,
        cache_read_tokens integer not null default 0,
        cache_write_tokens integer not null default 0,
        cost_usd_micros integer not null default 0,
        credits integer not null default 0,
        at integer not null
      );
      create index usage_home on usage(home_id, at);

      -- Message channels. A chat is linked to a Rudi user, a short-let guest (booking) or a cleaner.
      create table channel_links (
        id text primary key,
        channel text not null,
        external_id text not null,
        display text,
        user_id text references users(id) on delete cascade,
        booking_id text,
        cleaner_id text,
        home_id text,
        created_at integer not null,
        unique (channel, external_id)
      );
      -- Webhook retries must not run a command twice.
      create table inbound_seen (
        channel text not null,
        message_id text not null,
        at integer not null,
        primary key (channel, message_id)
      );
      create table link_codes (
        code_hash text primary key,
        user_id text not null references users(id) on delete cascade,
        expires_at integer not null,
        used_at integer,
        created_at integer not null
      );

      create table setup_requests (
        id text primary key,
        user_id text not null references users(id),
        offer text not null,
        protocol text not null,
        address text,
        units integer,
        notes text,
        status text not null default 'new',
        staff_note text,
        created_at integer not null,
        updated_at integer not null
      );

      -- Short-lets
      create table cleaners (
        id text primary key,
        owner_id text not null references users(id) on delete cascade,
        name text not null,
        phone text,
        join_code text not null unique,
        created_at integer not null
      );
      create table unit_settings (
        home_id text primary key references homes(id) on delete cascade,
        cleaner_id text references cleaners(id) on delete set null,
        cleaning_hours integer not null default 4,
        rules text not null default '{}'
      );
      create table bookings (
        id text primary key,
        home_id text not null references homes(id) on delete cascade,
        guest_name text not null,
        guest_phone text,
        check_in integer not null,
        check_out integer not null,
        status text not null default 'upcoming',
        join_code text not null unique,
        checked_in_at integer,
        checked_out_at integer,
        cleaning_started_at integer,
        ready_at integer,
        cleaning_alerted_at integer,
        created_at integer not null
      );
      create index bookings_home on bookings(home_id, check_in);
      create table access_codes (
        id text primary key,
        home_id text not null references homes(id) on delete cascade,
        booking_id text,
        holder text not null,
        holder_name text,
        code_sealed text not null,
        starts_at integer not null,
        ends_at integer not null,
        revoked_at integer,
        created_at integer not null
      );
      create index access_codes_home on access_codes(home_id);
    `,
  },
];
