export type EliminationBracket = "winners" | "losers" | "final";

export type TournamentMatch = {
  id: string; bracket: EliminationBracket | "groups" | "thirdPlace"; round: number; number: number;
  groupNumber: number | null; homeTeamId: string; homeTeam: string; awayTeamId: string; awayTeam: string;
  homeScore: number | null; awayScore: number | null; court: number; scheduledAt: string | null;
};

export interface TournamentGroupStanding {
  teamId: string;
  name: string;
  played: number;
  wins: number;
  draws: number;
  losses: number;
  goalsFor: number;
  goalsAgainst: number;
  goalDifference: number;
  points: number;
}

export interface TournamentGroup {
  groupNumber: number;
  name: string;
  standings: TournamentGroupStanding[];
}

export interface TournamentData {
  id: string;
  name: string;
  system: string;
  startDate: string;
  startTime: string;
  matchDurationMinutes: number;
  breakMinutes: number;
  venueCount: number;
  teamCount: number;
  teamSize: number;
  teams: { id: string; name: string; players: { firstName: string; lastName: string }[] }[];
  groups: TournamentGroup[];
  matches: TournamentMatch[];
  byes: { bracket: string; round: number; name: string; teamId?: string }[];
  standings: {
    rankLabel?: string; name: string; played: number; wins: number; draws: number; losses: number;
    goalsFor: number; goalsAgainst: number; goalDifference: number; points: number;
  }[];
  finalStandings: {
    rankLabel: string; name: string; played: number; wins: number; draws: number; losses: number;
    goalsFor: number; goalsAgainst: number; goalDifference: number; points: number;
  }[];
  knockoutTeamIds: string[];
  knockoutStarted: boolean;
  complete: boolean;
  winner: string | null;
}
