export type Json = string | number | boolean | null | { [key: string]: Json | undefined } | Json[];

type Table<Row, Insert = Partial<Row>, Update = Partial<Row>> = {
  Row: Row & Record<string, unknown>;
  Insert: Insert & Record<string, unknown>;
  Update: Update & Record<string, unknown>;
  Relationships: [];
};

export interface Profile {
  id: string;
  username: string;
  ziza_number: string;
  display_name: string;
  avatar_url: string | null;
  hide_online_status: boolean;
  read_receipts_enabled: boolean;
  disappearing_messages: "off" | "1m" | "1h" | "24h" | "7d";
  is_pro: boolean;
  storage_limit_bytes: number;
  selected_theme: "obsidian" | "royal-gold" | "emerald-matrix" | "sunset-crimson";
  selected_icon: "default" | "gold" | "stealth" | "neon";
  pro_plan: "monthly" | "lifetime" | null;
  pro_expires_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface Contact {
  id: string;
  user_id: string;
  contact_id: string;
  status: "pending" | "accepted" | "rejected";
  requested_at: string;
  accepted_at: string | null;
}

export interface Folder {
  id: string;
  owner_id: string;
  parent_id: string | null;
  name: string;
  created_at: string;
}

export interface VaultFile {
  id: string;
  owner_id: string;
  folder_id: string | null;
  name: string;
  file_name: string;
  storage_path: string;
  content_type: string;
  file_size: number;
  created_at: string;
  updated_at: string;
}

export interface Conversation {
  id: string;
  type: "direct" | "group";
  name: string | null;
  created_by: string;
  created_at: string;
}

export interface ConversationMember {
  conversation_id: string;
  user_id: string;
  joined_at: string;
  last_read_at: string;
}

export interface Message {
  id: string;
  conversation_id: string;
  sender_id: string;
  reply_to_id: string | null;
  type: "text" | "image" | "document" | "voice" | "video" | "call";
  body: string | null;
  media_path: string | null;
  media_bucket: "chat-media" | "vault";
  vault_file_id: string | null;
  duration_seconds: number | null;
  created_at: string;
  edited_at: string | null;
  deleted_at: string | null;
  expires_at: string | null;
}

export interface CallSignal {
  id: string;
  call_id: string;
  conversation_id: string;
  caller_id: string;
  callee_id: string;
  call_type: "audio" | "video";
  status: "ringing" | "accepted" | "ended";
  offer: Json;
  answer: Json | null;
  caller_candidates: Json[];
  callee_candidates: Json[];
  created_at: string;
  updated_at: string;
}

export interface Streak {
  conversation_id: string;
  user_a: string;
  user_b: string;
  user_a_last_message_date: string | null;
  user_b_last_message_date: string | null;
  last_completed_date: string | null;
  current_count: number;
  expires_at: string | null;
}

export interface Story {
  id: string;
  user_id: string;
  type: "text" | "image";
  content: string | null;
  media_path: string | null;
  created_at: string;
  expires_at: string;
}

export interface Database {
  public: {
    Tables: {
      folders: Table<Folder, Pick<Folder, "owner_id" | "name"> & Partial<Pick<Folder, "parent_id">>>;
      files: Table<VaultFile, Pick<VaultFile, "owner_id" | "name" | "storage_path" | "content_type" | "file_size"> & Partial<Pick<VaultFile, "folder_id">>>;
      profiles: Table<Profile>;
      payments: Table<{
        id: number;
        user_id: string;
        reference: string;
        amount_kobo: number;
        currency: "NGN";
        plan: "monthly" | "lifetime" | "vanity";
        custom_ziza_number: string | null;
        status: "success";
        paid_at: string;
      }>;
      push_tokens: Table<
        { user_id: string; token: string; platform: "android"; updated_at: string },
        Pick<{ user_id: string; token: string; platform: "android" }, "user_id" | "token" | "platform">
      >;
      contacts: Table<Contact, Pick<Contact, "user_id" | "contact_id">>;
      conversations: Table<Conversation>;
      conversation_members: Table<ConversationMember>;
      messages: Table<Message, Pick<Message, "conversation_id" | "sender_id"> & Partial<Pick<Message, "reply_to_id" | "type" | "body" | "media_path" | "media_bucket" | "vault_file_id" | "duration_seconds">>>;
      call_signals: Table<
        CallSignal,
        Pick<CallSignal, "call_id" | "conversation_id" | "caller_id" | "callee_id" | "call_type" | "offer">
          & Partial<Pick<CallSignal, "status">>
      >;
      message_reactions: Table<{ message_id: string; user_id: string; emoji: string; created_at: string }, Pick<{ message_id: string; user_id: string; emoji: string }, "message_id" | "user_id" | "emoji">>;
      message_receipts: Table<{ message_id: string; user_id: string; delivered_at: string | null; read_at: string | null }>;
      streaks: Table<Streak>;
      stories: Table<Story, Pick<Story, "user_id" | "type"> & Partial<Pick<Story, "content" | "media_path">>>;
      blocks: Table<{ blocker_id: string; blocked_id: string; created_at: string }, Pick<{ blocker_id: string; blocked_id: string }, "blocker_id" | "blocked_id">>;
    };
    Views: Record<string, never>;
    Functions: {
      lookup_ziza_number: {
        Args: { p_ziza_number: string };
        Returns: Array<{ user_id: string; username: string; display_name: string; ziza_number: string; avatar_url: string | null }>;
      };
      send_contact_request: { Args: { p_ziza_number: string }; Returns: string };
      respond_to_contact_request: { Args: { p_request_id: string; p_accept: boolean }; Returns: undefined };
      create_direct_conversation: { Args: { p_contact_id: string }; Returns: string };
      create_group_conversation: { Args: { p_name: string; p_member_ids: string[] }; Returns: string };
      mark_message_read: { Args: { p_message_id: string }; Returns: boolean };
      mark_conversation_read: { Args: { p_conversation_id: string }; Returns: undefined };
      is_conversation_member: { Args: { p_conversation_id: string; p_user_id?: string }; Returns: boolean };
      reserve_ziza_number: { Args: { p_ziza_number: string }; Returns: boolean };
      apply_paystack_payment: {
        Args: {
          p_user_id: string;
          p_reference: string;
          p_amount_kobo: number;
          p_currency: string;
          p_plan: string;
          p_custom_ziza_number?: string | null;
        };
        Returns: boolean;
      };
      block_user: { Args: { p_user_id: string }; Returns: undefined };
      unblock_user: { Args: { p_user_id: string }; Returns: undefined };
      get_vault_usage: { Args: Record<string, never>; Returns: number };
      append_call_candidate: {
        Args: { p_signal_id: string; p_candidate: Json; p_candidate_side: "caller" | "callee" };
        Returns: boolean;
      };
      respond_to_call_signal: {
        Args: { p_signal_id: string; p_status: "accepted" | "ended"; p_answer?: Json | null };
        Returns: boolean;
      };
      end_call_signal: { Args: { p_signal_id: string }; Returns: boolean };
    };
    Enums: {
      contact_status: Contact["status"];
      disappearing_message_setting: Profile["disappearing_messages"];
      conversation_type: Conversation["type"];
      message_type: Message["type"];
      story_type: Story["type"];
    };
    CompositeTypes: Record<string, never>;
  };
}
