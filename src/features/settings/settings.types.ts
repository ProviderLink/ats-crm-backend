export interface ISettings {
  _id: string;
  email: {
    fromEmail: string;
    fromName: string;
  };
  ai: {
    provider: 'claude' | 'openai';
    resumeValidation: boolean;
    candidateScoring: boolean;
    resumeParsing: boolean;
    reviewWorkText: boolean;
  };
  applicationConfirmation: {
    enabled: boolean;
    templateId: string | null;
  };
  /** Email each submitted EOD to its client. */
  eodClientEmail: {
    enabled: boolean;
  };
  companyTimezone: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface UpdateSettingsInput {
  email?: {
    fromEmail?: string;
    fromName?: string;
  };
  ai?: {
    provider?: 'claude' | 'openai';
    resumeValidation?: boolean;
    candidateScoring?: boolean;
    resumeParsing?: boolean;
    reviewWorkText?: boolean;
  };
  applicationConfirmation?: {
    enabled?: boolean;
    templateId?: string | null;
  };
  eodClientEmail?: {
    enabled?: boolean;
  };
  companyTimezone?: string;
}
