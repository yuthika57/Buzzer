/** HTTP management responses; permissions are computed and enforced by the backend. */
export interface Course { id: number; name: string; semester: string }

export interface Game {
  id: number;
  title: string;
  description: string;
  max_players: number;
  course_id: number | null;
  created_at: string;
  archived_at: string | null;
  is_played: boolean;
  is_live?: boolean;
  live_room_code?: string | null;
  session_count: number;
}

export interface GameImage {
  id: string;
  displayName: string;
  mimeType: string;
  width: number;
  height: number;
  byteSize: number;
  createdAt: string;
  usage: { questionId: number; questionNumber: number; slot: string }[];
}

export interface ImageLibraryResponse { items: GameImage[]; total: number }

export type SessionStatus = 'LOBBY' | 'IN_PROGRESS' | 'COMPLETED' | 'ABANDONED';

export interface SessionItem {
  session_id: string;
  room_code: string;
  status: SessionStatus;
  game_id: number;
  game_title: string;
  course_id: number;
  course_name: string;
  course_semester: string;
  host_display_name: string | null;
  created_at: string;
  completed_at: string | null;
  player_count: number;
  can_delete: boolean;
}

// MySQL DateTime values are UTC but the API may serialize them without a suffix.
export function sessionDate(value: string): string {
  const utc = /(?:Z|[+-]\d{2}:\d{2})$/i.test(value) ? value : `${value}Z`;
  return new Date(utc).toLocaleString();
}
