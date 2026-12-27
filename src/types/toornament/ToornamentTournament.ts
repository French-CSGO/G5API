export interface ToornamentLogo {
  logo_small: string;
  logo_medium: string;
  logo_large: string;
  original: string;
  id: string;
}

export interface ToornamentTournament {
  id: string;
  name: string;
  full_name?: string | null;
  /** For example "counterstrike2". */
  discipline?: string | null;
  status?: "pending" | "running" | "completed" | null;
  logo: ToornamentLogo | null;
  scheduled_date_start: string | null;
}