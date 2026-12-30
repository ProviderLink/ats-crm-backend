export interface IAssignment {
  _id: string;
  candidateId: string;
  clientId: string;
  /** The ATS hire record it was created from. */
  applicationId: string | null;
  companyName?: string;
  candidateName?: string;
  status: string;
  serviceType: string;
  roleTypeId: string | null;
  /** Work categories added for this assignment only. */
  extraCategoryIds: string[];
  /** Work categories hidden for this assignment only. */
  hiddenCategoryIds: string[];
  weeklyHours: number;
  startDate: Date;
  endDate: Date | null;
  accountManagerId: string;
  notes: string | null;
  createdBy: string | null;
  updatedBy: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface CreateAssignmentInput {
  candidateId: string;
  clientId: string;
  serviceType: string;
  roleTypeId?: string | null;
  extraCategoryIds?: string[];
  hiddenCategoryIds?: string[];
  weeklyHours?: number;
  startDate: Date | string;
  endDate?: Date | string | null;
  accountManagerId: string;
  status?: string;
  jobId?: string;
  notes?: string | null;
}

export interface UpdateAssignmentInput {
  serviceType?: string;
  roleTypeId?: string | null;
  extraCategoryIds?: string[];
  hiddenCategoryIds?: string[];
  weeklyHours?: number;
  startDate?: Date | string;
  endDate?: Date | string | null;
  accountManagerId?: string;
  status?: string;
  notes?: string | null;
}
