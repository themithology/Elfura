export interface DlQuery {
  type: 'movie' | 'tv';
  tmdbId: string;
  season?: number;
  episode?: number;
}

export interface DlMetadata {
  title: string;
  originalTitle?: string;
  year: string;
  imdbId: string | null;
}

export interface DlCandidate {
  name: string;
  quality: string;
  size: string;
  language: string;
  downloadUrl: string;
  source: string;
}

export interface DlSource {
  id: string;
  label: string;
  resolve(query: DlQuery, metadata: DlMetadata, signal?: AbortSignal): Promise<DlCandidate[]>;
}
