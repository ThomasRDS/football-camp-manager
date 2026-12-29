import type Database from "better-sqlite3";
import type { LocalFileStore } from "./local-file-store";
import type { RegistrationMailer } from "./registration-mailer";

export interface UserRecord {
  id: string;
  username: string;
  password_hash: string;
  role: "user" | "admin";
}

export interface CampRecord {
  id: string;
  title: string;
  location: string;
  starts_on: string;
  ends_on: string;
  description: string;
  promo_markdown: string;
  club: string;
  member_fee_cents: number;
  non_member_fee_cents: number;
  daily_start: string;
  daily_end: string;
  max_participants: number | null;
  logo_file_id: string | null;
  shirt_available: number;
  flyer_file_id: string | null;
  flyer_mime_type: string;
  flyer_original_name: string;
  is_public: number;
  registration_open: number;
  bank_transfer_enabled: number;
  payment_recipient: string;
  payment_iban: string;
  payment_bic: string;
  payment_reference: string;
  payment_link_label: string;
  payment_link_url: string;
  cash_payment: number;
  created_at: string;
  updated_at: string;
}

export interface ParticipantRecord {
  id: string;
  first_name: string;
  last_name: string;
  birth_date: string;
  address: string;
  email: string;
  phone: string;
  emergency_phone: string;
  is_member: number;
  is_coach: number;
  is_caregiver: number;
  preferred_foot: string;
  favorite_club: string;
  allergies: string;
  food_notes: string;
  notes: string;
  home_club: string;
  team: string;
  created_at: string;
  updated_at: string;
}

export interface AppOptions {
  db: Database.Database;
  fileStore: LocalFileStore;
  sessionSecret: string;
  publicUrl?: string;
  trustProxy?: number;
  production?: boolean;
  registrationMailer?: RegistrationMailer;
}
