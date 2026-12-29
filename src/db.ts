import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";

export function initializeDatabase(db: Database.Database): void {
  db.pragma("foreign_keys = ON");
  db.pragma("journal_mode = WAL");

  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL COLLATE NOCASE UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('user', 'admin')),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS sessions (
      sid TEXT PRIMARY KEY,
      sess TEXT NOT NULL,
      expired_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sessions_expired_at_idx ON sessions(expired_at);

    CREATE TABLE IF NOT EXISTS camps (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      location TEXT NOT NULL,
      starts_on TEXT NOT NULL,
      ends_on TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      promo_markdown TEXT NOT NULL DEFAULT '',
      club TEXT NOT NULL DEFAULT '',
      member_fee_cents INTEGER NOT NULL CHECK (member_fee_cents >= 0),
      non_member_fee_cents INTEGER NOT NULL CHECK (non_member_fee_cents >= 0),
      daily_start TEXT NOT NULL DEFAULT '08:00',
      daily_end TEXT NOT NULL DEFAULT '17:00',
      max_participants INTEGER CHECK (max_participants IS NULL OR max_participants > 0),
      logo_file_id TEXT,
      shirt_available INTEGER NOT NULL DEFAULT 1 CHECK (shirt_available IN (0, 1)),
      flyer_file_id TEXT,
      flyer_mime_type TEXT NOT NULL DEFAULT '',
      flyer_original_name TEXT NOT NULL DEFAULT '',
      is_public INTEGER NOT NULL DEFAULT 0 CHECK (is_public IN (0, 1)),
      registration_open INTEGER NOT NULL DEFAULT 0 CHECK (registration_open IN (0, 1)),
      bank_transfer_enabled INTEGER NOT NULL DEFAULT 0 CHECK (bank_transfer_enabled IN (0, 1)),
      payment_recipient TEXT NOT NULL DEFAULT '',
      payment_iban TEXT NOT NULL DEFAULT '',
      payment_bic TEXT NOT NULL DEFAULT '',
      payment_reference TEXT NOT NULL DEFAULT '',
      payment_link_label TEXT NOT NULL DEFAULT '',
      payment_link_url TEXT NOT NULL DEFAULT '',
      cash_payment INTEGER NOT NULL DEFAULT 0 CHECK (cash_payment IN (0, 1)),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CHECK (ends_on >= starts_on),
      CHECK (daily_end > daily_start)
    );

    CREATE TABLE IF NOT EXISTS participants (
      id TEXT PRIMARY KEY,
      first_name TEXT NOT NULL,
      last_name TEXT NOT NULL,
      birth_date TEXT NOT NULL,
      address TEXT NOT NULL DEFAULT '',
      email TEXT NOT NULL DEFAULT '',
      phone TEXT NOT NULL DEFAULT '',
      emergency_phone TEXT NOT NULL DEFAULT '',
      is_member INTEGER NOT NULL DEFAULT 0 CHECK (is_member IN (0, 1)),
      is_coach INTEGER NOT NULL DEFAULT 0 CHECK (is_coach IN (0, 1)),
      is_caregiver INTEGER NOT NULL DEFAULT 0 CHECK (is_caregiver IN (0, 1)),
      preferred_foot TEXT NOT NULL DEFAULT '' CHECK (preferred_foot IN ('', 'links', 'rechts', 'beidseitig')),
      favorite_club TEXT NOT NULL DEFAULT '',
      allergies TEXT NOT NULL DEFAULT '',
      food_notes TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      home_club TEXT NOT NULL DEFAULT '',
      team TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS participant_logs (
      id TEXT PRIMARY KEY,
      participant_id TEXT NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
      event TEXT NOT NULL,
      detail TEXT NOT NULL DEFAULT '',
      occurred_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS participant_logs_timeline_idx
      ON participant_logs(participant_id, occurred_at DESC);

    CREATE TABLE IF NOT EXISTS registrations (
      id TEXT PRIMARY KEY,
      participant_id TEXT NOT NULL REFERENCES participants(id) ON DELETE RESTRICT,
      camp_id TEXT NOT NULL REFERENCES camps(id) ON DELETE RESTRICT,
      registered_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'registered' CHECK (status IN ('registered', 'cancelled', 'waitlist')),
      payment_status TEXT NOT NULL DEFAULT 'open' CHECK (payment_status IN ('open', 'paid')),
      paid_at TEXT,
      skill INTEGER NOT NULL DEFAULT 3 CHECK (skill BETWEEN 1 AND 10),
      is_member_at_registration INTEGER NOT NULL CHECK (is_member_at_registration IN (0, 1)),
      fee_cents INTEGER NOT NULL CHECK (fee_cents >= 0),
      shirt_size TEXT NOT NULL DEFAULT '',
      position TEXT NOT NULL DEFAULT '',
      allergies TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS registrations_camp_idx ON registrations(camp_id, status);
    CREATE UNIQUE INDEX IF NOT EXISTS registrations_active_unique_idx
      ON registrations(participant_id, camp_id) WHERE status = 'registered';

    CREATE TABLE IF NOT EXISTS camp_finance_entries (
      id TEXT PRIMARY KEY,
      camp_id TEXT NOT NULL REFERENCES camps(id) ON DELETE RESTRICT,
      type TEXT NOT NULL CHECK (type IN ('income', 'expense')),
      amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
      description TEXT NOT NULL CHECK (length(description) BETWEEN 1 AND 240),
      entry_date TEXT NOT NULL,
      category TEXT NOT NULL CHECK (length(category) BETWEEN 1 AND 80),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS camp_finance_entries_camp_date_idx
      ON camp_finance_entries(camp_id, entry_date DESC, created_at DESC);

    CREATE TABLE IF NOT EXISTS schedule_activities (
      id TEXT PRIMARY KEY,
      camp_id TEXT NOT NULL REFERENCES camps(id) ON DELETE RESTRICT,
      activity_date TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      starts_at TEXT NOT NULL,
      ends_at TEXT NOT NULL,
      location TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL CHECK (category IN (
        'Anreise', 'Begrüßung', 'Aufwärmen', 'Training', 'Technik', 'Taktik',
        'Turnier', 'Spiel', 'Pause', 'Essen', 'Freizeit', 'Abschluss', 'Abreise'
      )),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CHECK (ends_at > starts_at)
    );
    CREATE INDEX IF NOT EXISTS schedule_activities_camp_day_idx
      ON schedule_activities(camp_id, activity_date, starts_at);

    CREATE TABLE IF NOT EXISTS schedule_activity_coaches (
      activity_id TEXT NOT NULL REFERENCES schedule_activities(id) ON DELETE CASCADE,
      coach_id TEXT NOT NULL REFERENCES participants(id) ON DELETE RESTRICT,
      PRIMARY KEY (activity_id, coach_id)
    );

    CREATE TABLE IF NOT EXISTS camp_day_coaches (
      id TEXT PRIMARY KEY,
      camp_id TEXT NOT NULL REFERENCES camps(id) ON DELETE RESTRICT,
      activity_date TEXT NOT NULL,
      coach_id TEXT NOT NULL REFERENCES participants(id) ON DELETE RESTRICT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (camp_id, activity_date, coach_id)
    );
    CREATE INDEX IF NOT EXISTS camp_day_coaches_camp_day_idx
      ON camp_day_coaches(camp_id, activity_date);

    CREATE TABLE IF NOT EXISTS camp_attendance_events (
      id TEXT PRIMARY KEY,
      registration_id TEXT NOT NULL REFERENCES registrations(id) ON DELETE RESTRICT,
      attendance_date TEXT NOT NULL,
      event_type TEXT NOT NULL CHECK (event_type IN ('check_in', 'check_out', 'absence')),
      reason TEXT NOT NULL DEFAULT '' CHECK (length(reason) <= 250),
      recorded_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS camp_attendance_registration_day_idx
      ON camp_attendance_events(registration_id, attendance_date, recorded_at DESC, id DESC);

    CREATE TABLE IF NOT EXISTS group_sessions (
      id TEXT PRIMARY KEY,
      camp_id TEXT NOT NULL REFERENCES camps(id) ON DELETE RESTRICT,
      name TEXT NOT NULL,
      mode TEXT NOT NULL CHECK (mode IN ('skill', 'temporarySkill', 'age', 'ageDescending', 'skillDescending', 'temporarySkillDescending', 'random')),
      event_date TEXT NOT NULL,
      team_count INTEGER NOT NULL CHECK (team_count BETWEEN 2 AND 16),
      include_absent INTEGER NOT NULL DEFAULT 0 CHECK (include_absent IN (0, 1)),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS group_sessions_camp_idx ON group_sessions(camp_id, updated_at DESC);

    CREATE TABLE IF NOT EXISTS group_teams (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES group_sessions(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      team_order INTEGER NOT NULL,
      UNIQUE (id, session_id),
      UNIQUE (session_id, team_order)
    );

    CREATE TABLE IF NOT EXISTS group_members (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      team_id TEXT NOT NULL,
      registration_id TEXT REFERENCES registrations(id) ON DELETE RESTRICT,
      participant_id TEXT REFERENCES participants(id) ON DELETE RESTRICT,
      temporary_skill INTEGER CHECK (temporary_skill BETWEEN 1 AND 10),
      member_order INTEGER NOT NULL,
      FOREIGN KEY (team_id, session_id) REFERENCES group_teams(id, session_id) ON DELETE CASCADE,
      CHECK ((registration_id IS NULL) != (participant_id IS NULL)),
      UNIQUE (session_id, registration_id),
      UNIQUE (session_id, participant_id),
      UNIQUE (team_id, member_order)
    );
    CREATE INDEX IF NOT EXISTS group_members_team_idx ON group_members(team_id, member_order);

    CREATE TABLE IF NOT EXISTS tournaments (
      id TEXT PRIMARY KEY,
      camp_id TEXT REFERENCES camps(id) ON DELETE RESTRICT,
      name TEXT NOT NULL,
      system TEXT NOT NULL CHECK (system IN ('roundRobin', 'singleElimination', 'doubleElimination', 'worldCup')),
      team_count INTEGER NOT NULL CHECK (team_count BETWEEN 2 AND 32),
      team_size INTEGER NOT NULL CHECK (team_size BETWEEN 1 AND 30),
      venue_count INTEGER NOT NULL CHECK (venue_count BETWEEN 1 AND 32),
      event_location TEXT NOT NULL DEFAULT '',
      is_public INTEGER NOT NULL DEFAULT 0 CHECK (is_public IN (0, 1)),
      public_token TEXT UNIQUE,
      group_size INTEGER NOT NULL DEFAULT 4 CHECK (group_size BETWEEN 2 AND 16),
      qualifiers_per_group INTEGER NOT NULL DEFAULT 2 CHECK (qualifiers_per_group BETWEEN 1 AND 16),
      third_place_match INTEGER NOT NULL DEFAULT 0 CHECK (third_place_match IN (0, 1)),
      knockout_started INTEGER NOT NULL DEFAULT 0 CHECK (knockout_started IN (0, 1)),
      plan_confirmed INTEGER NOT NULL DEFAULT 1 CHECK (plan_confirmed IN (0, 1)),
      show_player_names INTEGER NOT NULL DEFAULT 0 CHECK (show_player_names IN (0, 1)),
      organizer_name TEXT NOT NULL DEFAULT '',
      logo_file_id TEXT,
      beamer_layout_mode TEXT NOT NULL DEFAULT 'compact' CHECK (beamer_layout_mode IN ('compact', 'enlarged', 'grid')),
      beamer_ad_enabled INTEGER NOT NULL DEFAULT 0 CHECK (beamer_ad_enabled IN (0, 1)),
      beamer_ad_duration_seconds INTEGER NOT NULL DEFAULT 15 CHECK (beamer_ad_duration_seconds BETWEEN 5 AND 120),
      beamer_ad_file_id TEXT,
      beamer_ad_mime_type TEXT NOT NULL DEFAULT '' CHECK (beamer_ad_mime_type IN ('', 'image/jpeg', 'image/png', 'image/webp', 'video/mp4', 'video/webm')),
      match_duration_minutes INTEGER NOT NULL DEFAULT 15 CHECK (match_duration_minutes BETWEEN 1 AND 300),
      break_minutes INTEGER NOT NULL DEFAULT 5 CHECK (break_minutes BETWEEN 0 AND 240),
      start_date TEXT NOT NULL DEFAULT '2000-01-01',
      start_time TEXT NOT NULL DEFAULT '09:00',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS tournaments_camp_idx ON tournaments(camp_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS tournament_teams (
      id TEXT PRIMARY KEY,
      tournament_id TEXT NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      source_session_id TEXT REFERENCES group_sessions(id) ON DELETE SET NULL,
      source_team_id TEXT,
      team_order INTEGER NOT NULL,
      UNIQUE (tournament_id, team_order),
      UNIQUE (tournament_id, name)
    );

    CREATE TABLE IF NOT EXISTS tournament_team_members (
      team_id TEXT NOT NULL REFERENCES tournament_teams(id) ON DELETE CASCADE,
      registration_id TEXT NOT NULL REFERENCES registrations(id) ON DELETE RESTRICT,
      member_order INTEGER NOT NULL,
      PRIMARY KEY (team_id, registration_id),
      UNIQUE (team_id, member_order)
    );
    CREATE INDEX IF NOT EXISTS tournament_team_members_registration_idx
      ON tournament_team_members(registration_id);

    CREATE TABLE IF NOT EXISTS tournament_players (
      id TEXT PRIMARY KEY,
      tournament_id TEXT NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
      first_name TEXT NOT NULL CHECK (length(first_name) BETWEEN 1 AND 80),
      last_name TEXT NOT NULL CHECK (length(last_name) BETWEEN 1 AND 80),
      skill INTEGER NOT NULL DEFAULT 5 CHECK (skill BETWEEN 1 AND 10),
      team_id TEXT REFERENCES tournament_teams(id) ON DELETE SET NULL,
      player_order INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS tournament_players_tournament_idx
      ON tournament_players(tournament_id, player_order);

    CREATE TABLE IF NOT EXISTS tournament_matches (
      id TEXT PRIMARY KEY,
      tournament_id TEXT NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
      bracket TEXT NOT NULL DEFAULT 'winners' CHECK (bracket IN ('groups', 'winners', 'losers', 'final', 'thirdPlace')),
      round_number INTEGER NOT NULL,
      group_number INTEGER,
      match_number INTEGER NOT NULL,
      home_team_id TEXT NOT NULL REFERENCES tournament_teams(id) ON DELETE CASCADE,
      away_team_id TEXT NOT NULL REFERENCES tournament_teams(id) ON DELETE CASCADE,
      home_score INTEGER CHECK (home_score >= 0),
      away_score INTEGER CHECK (away_score >= 0),
      court_number INTEGER NOT NULL CHECK (court_number BETWEEN 1 AND 32),
      played_at TEXT,
      scheduled_at TEXT,
      UNIQUE (tournament_id, match_number)
    );
    CREATE INDEX IF NOT EXISTS tournament_matches_order_idx
      ON tournament_matches(tournament_id, round_number, match_number);

    CREATE TABLE IF NOT EXISTS tournament_byes (
      tournament_id TEXT NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
      bracket TEXT NOT NULL DEFAULT 'winners' CHECK (bracket IN ('winners', 'losers')),
      round_number INTEGER NOT NULL,
      slot_order INTEGER NOT NULL,
      team_id TEXT NOT NULL REFERENCES tournament_teams(id) ON DELETE CASCADE,
      PRIMARY KEY (tournament_id, bracket, round_number, slot_order)
    );
    CREATE INDEX IF NOT EXISTS tournament_byes_team_idx ON tournament_byes(team_id);

    CREATE TABLE IF NOT EXISTS badge_events (
      id TEXT PRIMARY KEY,
      camp_id TEXT NOT NULL REFERENCES camps(id) ON DELETE CASCADE,
      name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
      event_date TEXT NOT NULL,
      event_type TEXT NOT NULL DEFAULT 'dfb' CHECK (event_type IN ('dfb', 'neutral')),
      stations_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (camp_id, name, event_date)
    );
    CREATE INDEX IF NOT EXISTS badge_events_camp_idx
      ON badge_events(camp_id, event_date DESC);

    CREATE TABLE IF NOT EXISTS badge_results (
      id TEXT PRIMARY KEY,
      participant_id TEXT NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
      camp_id TEXT NOT NULL REFERENCES camps(id) ON DELETE RESTRICT,
      event_id TEXT REFERENCES badge_events(id) ON DELETE SET NULL,
      event_name TEXT NOT NULL,
      event_date TEXT NOT NULL,
      dribbling INTEGER NOT NULL CHECK (dribbling BETWEEN 0 AND 60),
      short_pass INTEGER NOT NULL CHECK (short_pass BETWEEN 0 AND 60),
      heading INTEGER NOT NULL CHECK (heading BETWEEN 0 AND 60),
      crossing INTEGER NOT NULL CHECK (crossing BETWEEN 0 AND 60),
      penalty INTEGER NOT NULL CHECK (penalty BETWEEN 0 AND 60),
      total_score INTEGER NOT NULL CHECK (total_score >= 0),
      level TEXT NOT NULL CHECK (level IN ('Gold', 'Silber', 'Bronze', 'Teilgenommen')),
      station_scores TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS badge_results_participant_idx
      ON badge_results(participant_id, event_date DESC);

    CREATE TABLE IF NOT EXISTS participant_documents (
      id TEXT PRIMARY KEY,
      participant_id TEXT NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
      registration_id TEXT REFERENCES registrations(id) ON DELETE SET NULL,
      file_id TEXT NOT NULL UNIQUE,
      original_name TEXT NOT NULL,
      mime_type TEXT NOT NULL CHECK (mime_type IN ('application/pdf', 'image/jpeg', 'image/png', 'image/gif')),
      size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
      document_type TEXT NOT NULL CHECK (length(document_type) BETWEEN 1 AND 80),
      uploaded_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS participant_documents_participant_idx
      ON participant_documents(participant_id, uploaded_at DESC);

    CREATE TABLE IF NOT EXISTS training_resources (
      id TEXT PRIMARY KEY,
      camp_id TEXT NOT NULL REFERENCES camps(id) ON DELETE RESTRICT,
      file_id TEXT NOT NULL UNIQUE,
      original_name TEXT NOT NULL,
      title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
      description TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL CHECK (category IN ('Allgemein', 'Aufwärmen', 'Technik', 'Taktik', 'Kondition', 'Spielformen')),
      size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
      uploaded_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS training_resources_camp_idx
      ON training_resources(camp_id, uploaded_at DESC);

    CREATE TABLE IF NOT EXISTS training_resource_coaches (
      resource_id TEXT NOT NULL REFERENCES training_resources(id) ON DELETE CASCADE,
      coach_id TEXT NOT NULL REFERENCES participants(id) ON DELETE RESTRICT,
      PRIMARY KEY (resource_id, coach_id)
    );

    CREATE TABLE IF NOT EXISTS camp_gallery_settings (
      camp_id TEXT PRIMARY KEY REFERENCES camps(id) ON DELETE CASCADE,
      upload_token TEXT NOT NULL UNIQUE,
      is_public INTEGER NOT NULL DEFAULT 0 CHECK (is_public IN (0, 1)),
      show_on_homepage INTEGER NOT NULL DEFAULT 0 CHECK (show_on_homepage IN (0, 1)),
      upload_enabled INTEGER NOT NULL DEFAULT 0 CHECK (upload_enabled IN (0, 1)),
      access_enabled INTEGER NOT NULL DEFAULT 0 CHECK (access_enabled IN (0, 1)),
      access_code TEXT NOT NULL DEFAULT ''
    );
    INSERT OR IGNORE INTO camp_gallery_settings (camp_id, upload_token)
      SELECT id, lower(hex(randomblob(32))) FROM camps;

    CREATE TABLE IF NOT EXISTS camp_gallery_images (
      id TEXT PRIMARY KEY,
      camp_id TEXT NOT NULL REFERENCES camps(id) ON DELETE CASCADE,
      file_id TEXT NOT NULL UNIQUE,
      original_name TEXT NOT NULL,
      title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
      mime_type TEXT NOT NULL CHECK (mime_type IN ('image/jpeg', 'image/png', 'image/gif')),
      size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
      is_public INTEGER NOT NULL DEFAULT 0 CHECK (is_public IN (0, 1)),
      uploaded_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS camp_gallery_images_public_idx
      ON camp_gallery_images(camp_id, is_public, uploaded_at DESC);
  `);
  migrateCampGallerySettings(db);
  migrateCaregiverRole(db);
  migrateStaffParticipantSeparation(db);
  migrateGroupSessionOptions(db);
  migrateGroupSessionModes(db);
  migrateGroupMembersCoaches(db);
  migrateBadgeEventResults(db);
  migrateRegistrationPortal(db);
  migrateCampMarketingSettings(db);
  migrateTournamentSystemConstraint(db);
  migrateTournamentSettings(db);
  migrateTournamentOwnership(db);
  migrateTournamentBeamerSettings(db);
  migrateTournamentMatchSchema(db);
  migrateTournamentBracketColumns(db);
  migrateWaitlistStatus(db);
  migrateHomeClubAndTeam(db);
  migrateEmailQueue(db);
  migrateGalleryAccessProtection(db);
  migrateEmailTemplateTypes(db);
  db.exec(`CREATE TABLE IF NOT EXISTS camp_staff (
    id TEXT PRIMARY KEY,
    camp_id TEXT NOT NULL REFERENCES camps(id) ON DELETE CASCADE,
    participant_id TEXT NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('coach', 'caregiver')),
    added_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (camp_id, participant_id)
  );
  CREATE INDEX IF NOT EXISTS camp_staff_camp_idx ON camp_staff(camp_id);
  CREATE INDEX IF NOT EXISTS tournament_matches_bracket_idx
    ON tournament_matches(tournament_id, bracket, round_number, match_number);
    CREATE INDEX IF NOT EXISTS tournament_matches_group_idx
    ON tournament_matches(tournament_id, group_number, round_number);
    CREATE TABLE IF NOT EXISTS tournament_groups (
      id TEXT PRIMARY KEY,
      tournament_id TEXT NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
      group_number INTEGER NOT NULL,
      group_name TEXT NOT NULL,
      UNIQUE (tournament_id, group_number),
      UNIQUE (tournament_id, group_name)
    );
    CREATE TABLE IF NOT EXISTS tournament_group_teams (
      group_id TEXT NOT NULL REFERENCES tournament_groups(id) ON DELETE CASCADE,
      team_id TEXT NOT NULL REFERENCES tournament_teams(id) ON DELETE CASCADE,
      team_order INTEGER NOT NULL,
      PRIMARY KEY (group_id, team_id),
      UNIQUE (group_id, team_order)
    );`);
  db.prepare("DELETE FROM sessions WHERE expired_at <= ?").run(Date.now());
}

function migrateTournamentOwnership(db: Database.Database): void {
  const columns = db.pragma("table_info(tournaments)") as { name: string; notnull: number }[];
  const names = new Set(columns.map((column) => column.name));
  const campId = columns.find((column) => column.name === "camp_id");
  if (!campId || (!campId.notnull && names.has("event_location") && names.has("is_public") && names.has("public_token"))) {
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS tournaments_public_token_idx ON tournaments(public_token)");
    return;
  }
  db.pragma("foreign_keys = OFF");
  try {
    db.transaction(() => {
      db.exec(`
        CREATE TABLE tournaments_new (
          id TEXT PRIMARY KEY,
          camp_id TEXT REFERENCES camps(id) ON DELETE RESTRICT,
          name TEXT NOT NULL,
          system TEXT NOT NULL CHECK (system IN ('roundRobin', 'singleElimination', 'doubleElimination', 'worldCup')),
          team_count INTEGER NOT NULL CHECK (team_count BETWEEN 2 AND 32),
          team_size INTEGER NOT NULL CHECK (team_size BETWEEN 1 AND 30),
          venue_count INTEGER NOT NULL CHECK (venue_count BETWEEN 1 AND 32),
          event_location TEXT NOT NULL DEFAULT '',
          is_public INTEGER NOT NULL DEFAULT 0 CHECK (is_public IN (0, 1)),
          public_token TEXT UNIQUE,
          group_size INTEGER NOT NULL DEFAULT 4 CHECK (group_size BETWEEN 2 AND 16),
          qualifiers_per_group INTEGER NOT NULL DEFAULT 2 CHECK (qualifiers_per_group BETWEEN 1 AND 16),
          third_place_match INTEGER NOT NULL DEFAULT 0 CHECK (third_place_match IN (0, 1)),
          knockout_started INTEGER NOT NULL DEFAULT 0 CHECK (knockout_started IN (0, 1)),
          plan_confirmed INTEGER NOT NULL DEFAULT 1 CHECK (plan_confirmed IN (0, 1)),
          show_player_names INTEGER NOT NULL DEFAULT 0 CHECK (show_player_names IN (0, 1)),
          organizer_name TEXT NOT NULL DEFAULT '',
          logo_file_id TEXT,
          beamer_layout_mode TEXT NOT NULL DEFAULT 'compact' CHECK (beamer_layout_mode IN ('compact', 'enlarged', 'grid')),
          beamer_ad_enabled INTEGER NOT NULL DEFAULT 0 CHECK (beamer_ad_enabled IN (0, 1)),
          beamer_ad_duration_seconds INTEGER NOT NULL DEFAULT 15 CHECK (beamer_ad_duration_seconds BETWEEN 5 AND 120),
          beamer_ad_file_id TEXT,
          beamer_ad_mime_type TEXT NOT NULL DEFAULT '' CHECK (beamer_ad_mime_type IN ('', 'image/jpeg', 'image/png', 'image/webp', 'video/mp4', 'video/webm')),
          match_duration_minutes INTEGER NOT NULL DEFAULT 15 CHECK (match_duration_minutes BETWEEN 1 AND 300),
          break_minutes INTEGER NOT NULL DEFAULT 5 CHECK (break_minutes BETWEEN 0 AND 240),
          start_date TEXT NOT NULL DEFAULT '2000-01-01',
          start_time TEXT NOT NULL DEFAULT '09:00',
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        INSERT INTO tournaments_new
          (id, camp_id, name, system, team_count, team_size, venue_count, event_location, is_public, public_token,
           group_size, qualifiers_per_group, third_place_match, knockout_started, plan_confirmed,
           show_player_names, organizer_name, logo_file_id, beamer_layout_mode, beamer_ad_enabled,
           beamer_ad_duration_seconds, beamer_ad_file_id, beamer_ad_mime_type, match_duration_minutes,
           break_minutes, start_date, start_time, created_at, updated_at)
        SELECT id, camp_id, name, system, team_count, team_size, venue_count,
          ${names.has("event_location") ? "event_location" : "''"},
          ${names.has("is_public") ? "is_public" : "0"},
          ${names.has("public_token") ? "public_token" : "NULL"},
          group_size, qualifiers_per_group, third_place_match, knockout_started,
          ${names.has("plan_confirmed") ? "plan_confirmed" : "1"},
          ${names.has("show_player_names") ? "show_player_names" : "0"},
          ${names.has("organizer_name") ? "organizer_name" : "''"},
          ${names.has("logo_file_id") ? "logo_file_id" : "NULL"},
          ${names.has("beamer_layout_mode") ? "beamer_layout_mode" : "'compact'"},
          ${names.has("beamer_ad_enabled") ? "beamer_ad_enabled" : "0"},
          ${names.has("beamer_ad_duration_seconds") ? "beamer_ad_duration_seconds" : "15"},
          ${names.has("beamer_ad_file_id") ? "beamer_ad_file_id" : "NULL"},
          ${names.has("beamer_ad_mime_type") ? "beamer_ad_mime_type" : "''"},
          match_duration_minutes,
          break_minutes, start_date, start_time, created_at, updated_at
        FROM tournaments;
        DROP TABLE tournaments;
        ALTER TABLE tournaments_new RENAME TO tournaments;
        CREATE INDEX tournaments_camp_idx ON tournaments(camp_id, created_at DESC);
        CREATE UNIQUE INDEX tournaments_public_token_idx ON tournaments(public_token);
      `);
    })();
  } finally {
    db.pragma("foreign_keys = ON");
  }
}

function migrateRegistrationPortal(db: Database.Database): void {
  const participantColumns = db.pragma("table_info(participants)") as { name: string }[];
  const participantProfileColumns: [string, string][] = [
    ["preferred_foot", "TEXT NOT NULL DEFAULT '' CHECK (preferred_foot IN ('', 'links', 'rechts', 'beidseitig'))"],
    ["favorite_club", "TEXT NOT NULL DEFAULT ''"]
  ];
  for (const [column, definition] of participantProfileColumns) {
    if (!participantColumns.some((existing) => existing.name === column)) {
      db.exec(`ALTER TABLE participants ADD COLUMN ${column} ${definition}`);
    }
  }
  const campColumns = db.pragma("table_info(camps)") as { name: string }[];
  if (!campColumns.some((column) => column.name === "registration_open")) {
    db.exec("ALTER TABLE camps ADD COLUMN registration_open INTEGER NOT NULL DEFAULT 0 CHECK (registration_open IN (0, 1))");
  }
  if (!campColumns.some((column) => column.name === "club")) {
    db.exec("ALTER TABLE camps ADD COLUMN club TEXT NOT NULL DEFAULT ''");
  }
  const paymentColumns: [string, string][] = [
    ["max_participants", "INTEGER CHECK (max_participants IS NULL OR max_participants > 0)"],
    ["bank_transfer_enabled", "INTEGER NOT NULL DEFAULT 0 CHECK (bank_transfer_enabled IN (0, 1))"],
    ["payment_recipient", "TEXT NOT NULL DEFAULT ''"],
    ["payment_iban", "TEXT NOT NULL DEFAULT ''"],
    ["payment_bic", "TEXT NOT NULL DEFAULT ''"],
    ["payment_reference", "TEXT NOT NULL DEFAULT ''"],
    ["payment_link_label", "TEXT NOT NULL DEFAULT ''"],
    ["payment_link_url", "TEXT NOT NULL DEFAULT ''"],
    ["cash_payment", "INTEGER NOT NULL DEFAULT 0 CHECK (cash_payment IN (0, 1))"]
  ];
  for (const [column, definition] of paymentColumns) {
    if (!campColumns.some((existing) => existing.name === column)) {
      db.exec(`ALTER TABLE camps ADD COLUMN ${column} ${definition}`);
    }
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS registration_requests (
      id TEXT PRIMARY KEY,
      camp_id TEXT NOT NULL REFERENCES camps(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
      child_first_name TEXT NOT NULL,
      child_last_name TEXT NOT NULL,
      child_birth_date TEXT NOT NULL,
      guardian_name TEXT NOT NULL,
      guardian_email TEXT NOT NULL,
      guardian_phone TEXT NOT NULL,
      address TEXT NOT NULL DEFAULT '',
      emergency_phone TEXT NOT NULL DEFAULT '',
      shirt_size TEXT NOT NULL DEFAULT '',
      position TEXT NOT NULL DEFAULT '',
      preferred_foot TEXT NOT NULL DEFAULT '' CHECK (preferred_foot IN ('', 'links', 'rechts', 'beidseitig')),
      favorite_club TEXT NOT NULL DEFAULT '',
      is_member INTEGER NOT NULL DEFAULT 0 CHECK (is_member IN (0, 1)),
      allergies TEXT NOT NULL DEFAULT '',
      food_notes TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      home_club TEXT NOT NULL DEFAULT '',
      team TEXT NOT NULL DEFAULT '',
      email_consent_at TEXT NOT NULL,
      email_consent_version TEXT NOT NULL,
      participant_id TEXT REFERENCES participants(id) ON DELETE SET NULL,
      registration_id TEXT REFERENCES registrations(id) ON DELETE SET NULL,
      reviewed_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      submitted_at TEXT NOT NULL,
      reviewed_at TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS registration_requests_camp_status_idx
      ON registration_requests(camp_id, status, submitted_at);
    CREATE INDEX IF NOT EXISTS registration_requests_identity_idx
      ON registration_requests(camp_id, child_birth_date, child_last_name, child_first_name, status);
    CREATE TABLE IF NOT EXISTS registration_email_outbox (
      id TEXT PRIMARY KEY,
      request_id TEXT NOT NULL REFERENCES registration_requests(id) ON DELETE CASCADE,
      email_type TEXT NOT NULL CHECK (email_type IN ('receipt', 'approved', 'rejected', 'payment', 'waitlist', 'waitlistPromoted')),
      recipient TEXT NOT NULL,
      subject TEXT NOT NULL,
      body TEXT NOT NULL,
      html_body TEXT NOT NULL DEFAULT '',
      inline_logo BLOB,
      inline_logo_content_type TEXT,
      status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'processing', 'sent', 'failed')),
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      sent_at TEXT
    );
    CREATE INDEX IF NOT EXISTS registration_email_outbox_request_idx
      ON registration_email_outbox(request_id, email_type, created_at);
    CREATE TABLE IF NOT EXISTS registration_email_templates (
      email_type TEXT PRIMARY KEY CHECK (email_type IN ('receipt', 'approved', 'rejected', 'payment', 'waitlist', 'waitlistPromoted')),
      subject TEXT NOT NULL,
      body TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS email_queue (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      recipient TEXT NOT NULL,
      subject TEXT NOT NULL,
      body TEXT NOT NULL,
      html_body TEXT NOT NULL DEFAULT '',
      inline_logo BLOB,
      inline_logo_content_type TEXT,
      attachments_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed')),
      attempts INTEGER NOT NULL DEFAULT 0,
      next_retry_at TEXT,
      last_error TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      sent_at TEXT
    );
    CREATE INDEX IF NOT EXISTS email_queue_pending_idx
      ON email_queue(status, next_retry_at);
    CREATE TABLE IF NOT EXISTS newsletter_subscribers (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL COLLATE NOCASE UNIQUE,
      status TEXT NOT NULL CHECK (status IN ('pending', 'confirmed', 'unsubscribed')),
      consent_version TEXT NOT NULL,
      requested_at TEXT NOT NULL,
      confirmed_at TEXT,
      unsubscribed_at TEXT,
      confirmation_token_hash TEXT
    );
    CREATE INDEX IF NOT EXISTS newsletter_subscribers_status_idx
      ON newsletter_subscribers(status, confirmed_at);
    CREATE TABLE IF NOT EXISTS newsletter_campaigns (
      id TEXT PRIMARY KEY,
      subject TEXT NOT NULL,
      body TEXT NOT NULL,
      recipient_count INTEGER NOT NULL DEFAULT 0,
      sent_count INTEGER NOT NULL DEFAULT 0,
      failed_count INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL CHECK (status IN ('sending', 'sent', 'partial', 'failed')),
      created_at TEXT NOT NULL,
      completed_at TEXT
    );
    CREATE TABLE IF NOT EXISTS newsletter_images (
      id TEXT PRIMARY KEY,
      file_id TEXT NOT NULL,
      content_type TEXT NOT NULL CHECK (content_type IN ('image/jpeg', 'image/png', 'image/gif')),
      original_name TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);
  const requestColumns = db.pragma("table_info(registration_requests)") as { name: string }[];
  const requestProfileColumns: [string, string][] = [
    ["preferred_foot", "TEXT NOT NULL DEFAULT '' CHECK (preferred_foot IN ('', 'links', 'rechts', 'beidseitig'))"],
    ["favorite_club", "TEXT NOT NULL DEFAULT ''"],
    ["is_member", "INTEGER NOT NULL DEFAULT 0 CHECK (is_member IN (0, 1))"]
  ];
  for (const [column, definition] of requestProfileColumns) {
    if (!requestColumns.some((existing) => existing.name === column)) {
      db.exec(`ALTER TABLE registration_requests ADD COLUMN ${column} ${definition}`);
    }
  }
  const emailColumns = db.pragma("table_info(registration_email_outbox)") as { name: string }[];
  for (const [column, definition] of [
    ["html_body", "TEXT NOT NULL DEFAULT ''"],
    ["inline_logo", "BLOB"],
    ["inline_logo_content_type", "TEXT"]
  ] as const) {
    if (!emailColumns.some((existing) => existing.name === column)) {
      db.exec(`ALTER TABLE registration_email_outbox ADD COLUMN ${column} ${definition}`);
    }
  }
  const campaignColumns = db.pragma("table_info(newsletter_campaigns)") as { name: string }[];
  for (const [column, definition] of [
    ["campaign_type", "TEXT NOT NULL DEFAULT 'newsletter' CHECK (campaign_type IN ('newsletter', 'camp'))"],
    ["audience", "TEXT NOT NULL DEFAULT 'newsletter'"],
    ["camp_id", "TEXT"]
  ] as const) {
    if (!campaignColumns.some((existing) => existing.name === column)) {
      db.exec(`ALTER TABLE newsletter_campaigns ADD COLUMN ${column} ${definition}`);
    }
  }
}

function migrateWaitlistStatus(db: Database.Database): void {
  const schema = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'registrations'")
    .get() as { sql: string } | undefined;
  if (!schema || schema.sql.includes("'waitlist'")) return;
  db.pragma("foreign_keys = OFF");
  try {
    db.transaction(() => {
      db.exec(`
        CREATE TABLE registrations_new (
          id TEXT PRIMARY KEY,
          participant_id TEXT NOT NULL REFERENCES participants(id) ON DELETE RESTRICT,
          camp_id TEXT NOT NULL REFERENCES camps(id) ON DELETE RESTRICT,
          registered_at TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'registered' CHECK (status IN ('registered', 'cancelled', 'waitlist')),
          payment_status TEXT NOT NULL DEFAULT 'open' CHECK (payment_status IN ('open', 'paid')),
          paid_at TEXT,
          skill INTEGER NOT NULL DEFAULT 3 CHECK (skill BETWEEN 1 AND 10),
          is_member_at_registration INTEGER NOT NULL CHECK (is_member_at_registration IN (0, 1)),
          fee_cents INTEGER NOT NULL CHECK (fee_cents >= 0),
          shirt_size TEXT NOT NULL DEFAULT '',
          position TEXT NOT NULL DEFAULT '',
          allergies TEXT NOT NULL DEFAULT '',
          notes TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        INSERT INTO registrations_new SELECT * FROM registrations;
        DROP TABLE registrations;
        ALTER TABLE registrations_new RENAME TO registrations;
        CREATE INDEX IF NOT EXISTS registrations_camp_idx ON registrations(camp_id, status);
        CREATE UNIQUE INDEX IF NOT EXISTS registrations_active_unique_idx
          ON registrations(participant_id, camp_id) WHERE status = 'registered';
      `);
    })();
  } finally {
    db.pragma("foreign_keys = ON");
  }
}

function migrateHomeClubAndTeam(db: Database.Database): void {
  const participantColumns = db.pragma("table_info(participants)") as { name: string }[];
  for (const [column, definition] of [
    ["home_club", "TEXT NOT NULL DEFAULT ''"],
    ["team", "TEXT NOT NULL DEFAULT ''"]
  ] as const) {
    if (!participantColumns.some((existing) => existing.name === column)) {
      db.exec(`ALTER TABLE participants ADD COLUMN ${column} ${definition}`);
    }
  }
  const requestColumns = db.pragma("table_info(registration_requests)") as { name: string }[];
  for (const [column, definition] of [
    ["home_club", "TEXT NOT NULL DEFAULT ''"],
    ["team", "TEXT NOT NULL DEFAULT ''"]
  ] as const) {
    if (!requestColumns.some((existing) => existing.name === column)) {
      db.exec(`ALTER TABLE registration_requests ADD COLUMN ${column} ${definition}`);
    }
  }
}

function migrateEmailQueue(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS email_queue (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      recipient TEXT NOT NULL,
      subject TEXT NOT NULL,
      body TEXT NOT NULL,
      html_body TEXT NOT NULL DEFAULT '',
      inline_logo BLOB,
      inline_logo_content_type TEXT,
      attachments_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed')),
      attempts INTEGER NOT NULL DEFAULT 0,
      next_retry_at TEXT,
      last_error TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      sent_at TEXT
    );
    CREATE INDEX IF NOT EXISTS email_queue_pending_idx
      ON email_queue(status, next_retry_at);
  `);
}

function migrateGalleryAccessProtection(db: Database.Database): void {
  const columns = db.pragma("table_info(camp_gallery_settings)") as { name: string }[];
  for (const [column, definition] of [
    ["access_enabled", "INTEGER NOT NULL DEFAULT 0 CHECK (access_enabled IN (0, 1))"],
    ["access_code", "TEXT NOT NULL DEFAULT ''"]
  ] as const) {
    if (!columns.some((existing) => existing.name === column)) {
      db.exec(`ALTER TABLE camp_gallery_settings ADD COLUMN ${column} ${definition}`);
    }
  }
}

function migrateEmailTemplateTypes(db: Database.Database): void {
  const schema = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'registration_email_templates'")
    .get() as { sql: string } | undefined;
  if (!schema || schema.sql.includes("'payment'")) return;
  db.transaction(() => {
    db.exec(`
      CREATE TABLE registration_email_templates_new (
        email_type TEXT PRIMARY KEY CHECK (email_type IN ('receipt', 'approved', 'rejected', 'payment', 'waitlist', 'waitlistPromoted')),
        subject TEXT NOT NULL,
        body TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      INSERT INTO registration_email_templates_new (email_type, subject, body, updated_at)
        SELECT email_type, subject, body, updated_at FROM registration_email_templates;
      DROP TABLE registration_email_templates;
      ALTER TABLE registration_email_templates_new RENAME TO registration_email_templates;
    `);
  })();
  const outboxSchema = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'registration_email_outbox'")
    .get() as { sql: string } | undefined;
  if (!outboxSchema || outboxSchema.sql.includes("'payment'")) return;
  db.pragma("foreign_keys = OFF");
  try {
    db.transaction(() => {
      db.exec(`
        CREATE TABLE registration_email_outbox_new (
          id TEXT PRIMARY KEY,
          request_id TEXT NOT NULL REFERENCES registration_requests(id) ON DELETE CASCADE,
          email_type TEXT NOT NULL CHECK (email_type IN ('receipt', 'approved', 'rejected', 'payment', 'waitlist', 'waitlistPromoted')),
          recipient TEXT NOT NULL,
          subject TEXT NOT NULL,
          body TEXT NOT NULL,
          html_body TEXT NOT NULL DEFAULT '',
          inline_logo BLOB,
          inline_logo_content_type TEXT,
          status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'processing', 'sent', 'failed')),
          attempts INTEGER NOT NULL DEFAULT 0,
          last_error TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
          sent_at TEXT
        );
        INSERT INTO registration_email_outbox_new SELECT * FROM registration_email_outbox;
        DROP TABLE registration_email_outbox;
        ALTER TABLE registration_email_outbox_new RENAME TO registration_email_outbox;
        CREATE INDEX IF NOT EXISTS registration_email_outbox_request_idx
          ON registration_email_outbox(request_id, email_type, created_at);
      `);
    })();
  } finally {
    db.pragma("foreign_keys = ON");
  }
}

function migrateCampGallerySettings(db: Database.Database): void {
  const columns = db.pragma("table_info(camp_gallery_settings)") as { name: string }[];
  for (const [column, definition] of [
    ["is_public", "INTEGER NOT NULL DEFAULT 0 CHECK (is_public IN (0, 1))"],
    ["show_on_homepage", "INTEGER NOT NULL DEFAULT 0 CHECK (show_on_homepage IN (0, 1))"],
    ["upload_enabled", "INTEGER NOT NULL DEFAULT 0 CHECK (upload_enabled IN (0, 1))"]
  ] as const) {
    if (!columns.some((existing) => existing.name === column)) {
      db.exec(`ALTER TABLE camp_gallery_settings ADD COLUMN ${column} ${definition}`);
    }
  }
}

function migrateCampMarketingSettings(db: Database.Database): void {
  const columns = db.pragma("table_info(camps)") as { name: string }[];
  for (const [column, definition] of [
    ["promo_markdown", "TEXT NOT NULL DEFAULT ''"],
    ["shirt_available", "INTEGER NOT NULL DEFAULT 1 CHECK (shirt_available IN (0, 1))"],
    ["flyer_file_id", "TEXT"],
    ["flyer_mime_type", "TEXT NOT NULL DEFAULT ''"],
    ["flyer_original_name", "TEXT NOT NULL DEFAULT ''"]
  ] as const) {
    if (!columns.some((existing) => existing.name === column)) {
      db.exec(`ALTER TABLE camps ADD COLUMN ${column} ${definition}`);
    }
  }
}

function migrateCaregiverRole(db: Database.Database): void {
  const columns = db.pragma("table_info(participants)") as { name: string }[];
  if (!columns.some((column) => column.name === "is_caregiver")) {
    db.exec("ALTER TABLE participants ADD COLUMN is_caregiver INTEGER NOT NULL DEFAULT 0 CHECK (is_caregiver IN (0, 1))");
  }
}

function migrateStaffParticipantSeparation(db: Database.Database): void {
  const registrations = db.prepare(`
    SELECT r.id, r.participant_id AS participantId, r.camp_id AS campId
    FROM registrations r JOIN participants p ON p.id = r.participant_id
    WHERE r.status = 'registered' AND (p.is_coach = 1 OR p.is_caregiver = 1)
  `).all() as { id: string; participantId: string; campId: string }[];
  if (!registrations.length) return;
  const cancel = db.transaction(() => {
    for (const registration of registrations) {
      db.prepare("UPDATE registrations SET status = 'cancelled' WHERE id = ?").run(registration.id);
      db.prepare(`INSERT INTO participant_logs
        (id, participant_id, event, detail, occurred_at)
        VALUES (?, ?, 'camp_cancellation', 'Aktive Camp-Anmeldung durch die automatische Rollenbereinigung beendet', CURRENT_TIMESTAMP)`)
        .run(randomUUID(), registration.participantId);
    }
  });
  cancel();
}

function migrateGroupMembersCoaches(db: Database.Database): void {
  const columns = db.pragma("table_info(group_members)") as { name: string }[];
  if (columns.some((column) => column.name === "participant_id")) return;
  db.pragma("foreign_keys = OFF");
  try {
    db.transaction(() => {
      db.exec(`
        CREATE TABLE group_members_new (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          team_id TEXT NOT NULL,
          registration_id TEXT REFERENCES registrations(id) ON DELETE RESTRICT,
          participant_id TEXT REFERENCES participants(id) ON DELETE RESTRICT,
          temporary_skill INTEGER CHECK (temporary_skill BETWEEN 1 AND 10),
          member_order INTEGER NOT NULL,
          FOREIGN KEY (team_id, session_id) REFERENCES group_teams(id, session_id) ON DELETE CASCADE,
          CHECK ((registration_id IS NULL) != (participant_id IS NULL)),
          UNIQUE (session_id, registration_id),
          UNIQUE (session_id, participant_id),
          UNIQUE (team_id, member_order)
        );
        INSERT INTO group_members_new
          (id, session_id, team_id, registration_id, participant_id, temporary_skill, member_order)
          SELECT id, session_id, team_id, registration_id, NULL, temporary_skill, member_order
          FROM group_members;
        DROP TABLE group_members;
        ALTER TABLE group_members_new RENAME TO group_members;
        CREATE INDEX IF NOT EXISTS group_members_team_idx ON group_members(team_id, member_order);
      `);
    })();
  } finally {
    db.pragma("foreign_keys = ON");
  }
}

function migrateGroupSessionOptions(db: Database.Database): void {
  const columns = db.pragma("table_info(group_sessions)") as { name: string }[];
  if (!columns.some((column) => column.name === "include_absent")) {
    db.exec("ALTER TABLE group_sessions ADD COLUMN include_absent INTEGER NOT NULL DEFAULT 0 CHECK (include_absent IN (0, 1))");
  }
}

function migrateGroupSessionModes(db: Database.Database): void {
  const schema = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'group_sessions'")
    .get() as { sql: string } | undefined;
  if (!schema?.sql.includes("'temporarySkillDescending'")) {
    db.exec(`
      PRAGMA foreign_keys = OFF;
      CREATE TABLE group_sessions_new (
        id TEXT PRIMARY KEY,
        camp_id TEXT NOT NULL REFERENCES camps(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        mode TEXT NOT NULL CHECK (mode IN ('skill', 'temporarySkill', 'age', 'ageDescending', 'skillDescending', 'temporarySkillDescending', 'random')),
        event_date TEXT NOT NULL,
        team_count INTEGER NOT NULL CHECK (team_count BETWEEN 2 AND 16),
        include_absent INTEGER NOT NULL DEFAULT 0 CHECK (include_absent IN (0, 1)),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      INSERT INTO group_sessions_new (id, camp_id, name, mode, event_date, team_count, include_absent, created_at, updated_at)
        SELECT id, camp_id, name, mode, event_date, team_count, include_absent, created_at, updated_at FROM group_sessions;
      DROP TABLE group_sessions;
      ALTER TABLE group_sessions_new RENAME TO group_sessions;
      CREATE INDEX IF NOT EXISTS group_sessions_camp_idx ON group_sessions(camp_id, updated_at DESC);
      PRAGMA foreign_keys = ON;`);
  }
}

function migrateBadgeEventResults(db: Database.Database): void {
  let eventColumns = db.pragma("table_info(badge_events)") as { name: string }[];
  if (!eventColumns.some((column) => column.name === "event_type")) {
    db.exec("ALTER TABLE badge_events ADD COLUMN event_type TEXT NOT NULL DEFAULT 'dfb' CHECK (event_type IN ('dfb', 'neutral'))");
  }
  eventColumns = db.pragma("table_info(badge_events)") as { name: string }[];
  if (!eventColumns.some((column) => column.name === "stations_json")) {
    db.exec("ALTER TABLE badge_events ADD COLUMN stations_json TEXT NOT NULL DEFAULT '[]'");
  }
  const defaultStations = JSON.stringify([
    { name: "Dribbeln", maxScore: 60 },
    { name: "Kurzpass", maxScore: 60 },
    { name: "Kopfball", maxScore: 60 },
    { name: "Flanke", maxScore: 60 },
    { name: "Elfmeter", maxScore: 60 }
  ]);
  db.prepare("UPDATE badge_events SET stations_json = ? WHERE event_type = 'dfb' AND stations_json = '[]'")
    .run(defaultStations);

  let resultColumns = db.pragma("table_info(badge_results)") as { name: string }[];
  if (!resultColumns.some((column) => column.name === "event_id")) {
    db.exec("ALTER TABLE badge_results ADD COLUMN event_id TEXT REFERENCES badge_events(id) ON DELETE SET NULL");
  }
  resultColumns = db.pragma("table_info(badge_results)") as { name: string }[];
  if (!resultColumns.some((column) => column.name === "station_scores")) {
    db.exec("ALTER TABLE badge_results ADD COLUMN station_scores TEXT NOT NULL DEFAULT '[]'");
  }
  const resultSchema = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'badge_results'")
    .get() as { sql: string } | undefined;
  if (resultSchema?.sql.includes("BETWEEN 0 AND 50")) {
    db.pragma("foreign_keys = OFF");
    try {
      db.transaction(() => {
        db.exec(`CREATE TABLE badge_results_new (
          id TEXT PRIMARY KEY,
          participant_id TEXT NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
          camp_id TEXT NOT NULL REFERENCES camps(id) ON DELETE RESTRICT,
          event_id TEXT REFERENCES badge_events(id) ON DELETE SET NULL,
          event_name TEXT NOT NULL,
          event_date TEXT NOT NULL,
          dribbling INTEGER NOT NULL CHECK (dribbling BETWEEN 0 AND 60),
          short_pass INTEGER NOT NULL CHECK (short_pass BETWEEN 0 AND 60),
          heading INTEGER NOT NULL CHECK (heading BETWEEN 0 AND 60),
          crossing INTEGER NOT NULL CHECK (crossing BETWEEN 0 AND 60),
          penalty INTEGER NOT NULL CHECK (penalty BETWEEN 0 AND 60),
          total_score INTEGER NOT NULL CHECK (total_score >= 0),
          level TEXT NOT NULL CHECK (level IN ('Gold', 'Silber', 'Bronze', 'Teilgenommen')),
          station_scores TEXT NOT NULL DEFAULT '[]',
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        INSERT INTO badge_results_new
          (id, participant_id, camp_id, event_id, event_name, event_date, dribbling,
           short_pass, heading, crossing, penalty, total_score, level, station_scores, created_at, updated_at)
        SELECT id, participant_id, camp_id, event_id, event_name, event_date, dribbling,
          short_pass, heading, crossing, penalty, total_score, level, station_scores, created_at, updated_at
        FROM badge_results;
        DROP TABLE badge_results;
        ALTER TABLE badge_results_new RENAME TO badge_results;`);
      })();
    } finally {
      db.pragma("foreign_keys = ON");
    }
  }
  const legacyResults = db.prepare(`SELECT id, dribbling, short_pass AS shortPass, heading, crossing, penalty
    FROM badge_results WHERE station_scores = '[]'`).all() as
    { id: string; dribbling: number; shortPass: number; heading: number; crossing: number; penalty: number }[];
  const saveScores = db.prepare("UPDATE badge_results SET station_scores = ? WHERE id = ?");
  for (const result of legacyResults) {
    saveScores.run(JSON.stringify([result.dribbling, result.shortPass, result.heading, result.crossing, result.penalty]), result.id);
  }
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS badge_results_event_participant_idx
    ON badge_results(event_id, participant_id) WHERE event_id IS NOT NULL`);
}

function migrateTournamentSystemConstraint(db: Database.Database): void {
  const schema = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'tournaments'")
    .get() as { sql: string } | undefined;
  if (!schema || schema.sql.includes("'worldCup'")) return;

  db.pragma("foreign_keys = OFF");
  try {
    db.transaction(() => {
      db.exec(`
        CREATE TABLE tournaments_new (
          id TEXT PRIMARY KEY,
          camp_id TEXT NOT NULL REFERENCES camps(id) ON DELETE RESTRICT,
          name TEXT NOT NULL,
          system TEXT NOT NULL CHECK (system IN ('roundRobin', 'singleElimination', 'doubleElimination', 'worldCup')),
          team_count INTEGER NOT NULL CHECK (team_count BETWEEN 2 AND 32),
          team_size INTEGER NOT NULL CHECK (team_size BETWEEN 1 AND 30),
          venue_count INTEGER NOT NULL CHECK (venue_count BETWEEN 1 AND 32),
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        INSERT INTO tournaments_new (id, camp_id, name, system, team_count, team_size, venue_count, created_at, updated_at)
          SELECT id, camp_id, name, system, team_count, team_size, venue_count, created_at, updated_at FROM tournaments;
        DROP TABLE tournaments;
        ALTER TABLE tournaments_new RENAME TO tournaments;
        CREATE INDEX tournaments_camp_idx ON tournaments(camp_id, created_at DESC);
      `);
    })();
  } finally {
    db.pragma("foreign_keys = ON");
  }
}

function migrateTournamentSettings(db: Database.Database): void {
  const columns = new Set((db.pragma("table_info(tournaments)") as { name: string }[]).map((column) => column.name));
  const additions: [string, string][] = [
    ["group_size", "INTEGER NOT NULL DEFAULT 4 CHECK (group_size BETWEEN 2 AND 16)"],
    ["qualifiers_per_group", "INTEGER NOT NULL DEFAULT 2 CHECK (qualifiers_per_group BETWEEN 1 AND 16)"],
    ["third_place_match", "INTEGER NOT NULL DEFAULT 0 CHECK (third_place_match IN (0, 1))"],
    ["knockout_started", "INTEGER NOT NULL DEFAULT 0 CHECK (knockout_started IN (0, 1))"],
    ["plan_confirmed", "INTEGER NOT NULL DEFAULT 1 CHECK (plan_confirmed IN (0, 1))"],
    ["show_player_names", "INTEGER NOT NULL DEFAULT 0 CHECK (show_player_names IN (0, 1))"],
    ["organizer_name", "TEXT NOT NULL DEFAULT ''"],
    ["logo_file_id", "TEXT"],
    ["match_duration_minutes", "INTEGER NOT NULL DEFAULT 15 CHECK (match_duration_minutes BETWEEN 1 AND 300)"],
    ["break_minutes", "INTEGER NOT NULL DEFAULT 5 CHECK (break_minutes BETWEEN 0 AND 240)"],
    ["start_date", "TEXT NOT NULL DEFAULT '2000-01-01'"],
    ["start_time", "TEXT NOT NULL DEFAULT '09:00'"]
  ];
  for (const [name, definition] of additions) {
    if (!columns.has(name)) {
      db.exec(`ALTER TABLE tournaments ADD COLUMN ${name} ${definition}`);
      if (name === "start_date") {
        db.exec(`UPDATE tournaments SET start_date = (
          SELECT starts_on FROM camps WHERE camps.id = tournaments.camp_id
        )`);
      }
      if (name === "plan_confirmed") {
        db.exec(`UPDATE tournaments SET plan_confirmed = 0
          WHERE camp_id IS NULL AND system = 'worldCup'
            AND NOT EXISTS (SELECT 1 FROM tournament_matches WHERE tournament_matches.tournament_id = tournaments.id)`);
      }
    }
  }
}

function migrateTournamentBeamerSettings(db: Database.Database): void {
  const columns = new Set((db.pragma("table_info(tournaments)") as { name: string }[]).map((column) => column.name));
  const additions: [string, string][] = [
    ["beamer_layout_mode", "TEXT NOT NULL DEFAULT 'compact' CHECK (beamer_layout_mode IN ('compact', 'enlarged', 'grid'))"],
    ["beamer_ad_enabled", "INTEGER NOT NULL DEFAULT 0 CHECK (beamer_ad_enabled IN (0, 1))"],
    ["beamer_ad_duration_seconds", "INTEGER NOT NULL DEFAULT 15 CHECK (beamer_ad_duration_seconds BETWEEN 5 AND 120)"],
    ["beamer_ad_file_id", "TEXT"],
    ["beamer_ad_mime_type", "TEXT NOT NULL DEFAULT '' CHECK (beamer_ad_mime_type IN ('', 'image/jpeg', 'image/png', 'image/webp', 'video/mp4', 'video/webm'))"]
  ];
  for (const [name, definition] of additions) {
    if (!columns.has(name)) db.exec(`ALTER TABLE tournaments ADD COLUMN ${name} ${definition}`);
  }
}

function migrateTournamentMatchSchema(db: Database.Database): void {
  const schema = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'tournament_matches'")
    .get() as { sql: string } | undefined;
  if (!schema || (schema.sql.includes("'groups'") && schema.sql.includes("'thirdPlace'"))) return;
  const columns = new Set((db.pragma("table_info(tournament_matches)") as { name: string }[]).map((column) => column.name));
  const bracket = columns.has("bracket") ? "bracket" : "'winners'";
  const groupNumber = columns.has("group_number") ? "group_number" : "NULL";
  const scheduledAt = columns.has("scheduled_at") ? "scheduled_at" : "NULL";
  db.pragma("foreign_keys = OFF");
  try {
    db.transaction(() => {
      db.exec(`
        CREATE TABLE tournament_matches_new (
          id TEXT PRIMARY KEY,
          tournament_id TEXT NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
          bracket TEXT NOT NULL DEFAULT 'winners' CHECK (bracket IN ('groups', 'winners', 'losers', 'final', 'thirdPlace')),
          round_number INTEGER NOT NULL,
          group_number INTEGER,
          match_number INTEGER NOT NULL,
          home_team_id TEXT NOT NULL REFERENCES tournament_teams(id) ON DELETE CASCADE,
          away_team_id TEXT NOT NULL REFERENCES tournament_teams(id) ON DELETE CASCADE,
          home_score INTEGER CHECK (home_score >= 0),
          away_score INTEGER CHECK (away_score >= 0),
          court_number INTEGER NOT NULL CHECK (court_number BETWEEN 1 AND 32),
          played_at TEXT,
          scheduled_at TEXT,
          UNIQUE (tournament_id, match_number)
        );
        INSERT INTO tournament_matches_new
          (id, tournament_id, bracket, round_number, group_number, match_number, home_team_id, away_team_id,
           home_score, away_score, court_number, played_at, scheduled_at)
        SELECT id, tournament_id, ${bracket}, round_number, ${groupNumber}, match_number, home_team_id, away_team_id,
          home_score, away_score, court_number, played_at, ${scheduledAt}
        FROM tournament_matches;
        DROP TABLE tournament_matches;
        ALTER TABLE tournament_matches_new RENAME TO tournament_matches;
        CREATE INDEX tournament_matches_order_idx ON tournament_matches(tournament_id, round_number, match_number);
        CREATE INDEX tournament_matches_bracket_idx
          ON tournament_matches(tournament_id, bracket, round_number, match_number);
      `);
    })();
  } finally {
    db.pragma("foreign_keys = ON");
  }
}

function migrateTournamentBracketColumns(db: Database.Database): void {
  const matchColumns = db.pragma("table_info(tournament_matches)") as { name: string }[];
  if (!matchColumns.some((column) => column.name === "bracket")) {
    db.exec(`ALTER TABLE tournament_matches ADD COLUMN bracket TEXT NOT NULL DEFAULT 'winners'
      CHECK (bracket IN ('winners', 'losers', 'final'))`);
  }
  db.exec(`CREATE INDEX IF NOT EXISTS tournament_matches_bracket_idx
    ON tournament_matches(tournament_id, bracket, round_number, match_number)`);

  const byeColumns = db.pragma("table_info(tournament_byes)") as { name: string }[];
  if (byeColumns.some((column) => column.name === "bracket")) return;

  db.pragma("foreign_keys = OFF");
  try {
    db.transaction(() => {
      db.exec(`
        CREATE TABLE tournament_byes_new (
          tournament_id TEXT NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
          bracket TEXT NOT NULL DEFAULT 'winners' CHECK (bracket IN ('winners', 'losers')),
          round_number INTEGER NOT NULL,
          slot_order INTEGER NOT NULL,
          team_id TEXT NOT NULL REFERENCES tournament_teams(id) ON DELETE CASCADE,
          PRIMARY KEY (tournament_id, bracket, round_number, slot_order)
        );
        INSERT INTO tournament_byes_new (tournament_id, bracket, round_number, slot_order, team_id)
          SELECT tournament_id, 'winners', round_number, slot_order, team_id FROM tournament_byes;
        DROP TABLE tournament_byes;
        ALTER TABLE tournament_byes_new RENAME TO tournament_byes;
        CREATE INDEX IF NOT EXISTS tournament_byes_team_idx ON tournament_byes(team_id);
      `);
    })();
  } finally {
    db.pragma("foreign_keys = ON");
  }
}
