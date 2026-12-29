export interface YunxiaoUser {
  id: string;
  name: string;
  lastOrganization?: string;
}

export interface YunxiaoOrg {
  id: string;
  name: string;
  description?: string;
}

export interface YunxiaoProject {
  id: string;
  name: string;
  customCode?: string;
  description?: string;
  statusName?: string;
}

export interface YunxiaoSprint {
  id: string;
  name: string;
  status?: string;
  startDate?: number | null;
  endDate?: number | null;
}

export interface YunxiaoWorkflowStatus {
  id: string;
  name: string;
  displayName: string;
  nameEn?: string;
}

export interface YunxiaoImageRef {
  fileId: string;
  name: string;
  proxyUrl: string;
}

export interface YunxiaoComment {
  id: string;
  content: string;
  rawContent?: string;
  authorName: string;
  authorId?: string;
  createdAt: number;
  images: YunxiaoImageRef[];
}

export interface YunxiaoActivity {
  id: string;
  eventType: string;
  actionType: string;
  eventTime: number;
  operatorId?: string;
  operatorName: string;
  propertyName?: string;
  propertyType?: string;
  oldValue?: string;
  newValue?: string;
  summary: string;
}

export interface YunxiaoAttachment {
  id: string;
  name: string;
  size?: number;
  suffix?: string;
  url?: string;
  proxyUrl?: string;
  creatorName?: string;
  createdAt?: number;
}

export interface YunxiaoWorkitemSummary {
  id: string;
  serialNumber: string;
  subject: string;
  category: string; // Req | Bug | Task | Local
  workitemTypeId?: string;
  workitemTypeName: string;
  statusId: string;
  statusName: string;
  assignedToId?: string;
  assignedToName: string;
  creatorName: string;
  verifierIds: string[];
  verifierNames: string[];
  verifierName: string;
  participantIds: string[];
  participantNames: string[];
  priority: string;
  seriousLevel: string;
  sprintId?: string;
  sprintName?: string;
  projectId?: string;
  projectName?: string;
  createdAt: number;
  updatedAt: number;
  isMine: boolean;
  isLocal?: boolean;
  isPinned?: boolean;
  workflowStatuses?: YunxiaoWorkflowStatus[];
  webUrl?: string;
}

export interface YunxiaoWorkitemDetail extends YunxiaoWorkitemSummary {
  descriptionMarkdown: string;
  descriptionHtml?: string;
  images: YunxiaoImageRef[];
  comments: YunxiaoComment[];
  commentsLoadFailed?: boolean;
  commentsPartial?: boolean;
  activities?: YunxiaoActivity[];
  attachments: YunxiaoAttachment[];
  attachmentsLoadFailed?: boolean;
  workflowStatuses: YunxiaoWorkflowStatus[];
  // Optional structured fields populated when this item originates from Testhub
  isTestcase?: boolean;
  testRepoId?: string;
  testRepoName?: string;
  directoryId?: string;
  directoryName?: string;
  testcaseType?: string;
  testcaseLabels?: Array<{ id: string; name: string; color?: string }>;
  preConditionMarkdown?: string;
  stepsMode?: 'TEXT' | 'STEP';
  stepContentMarkdown?: string;
  expectedResultMarkdown?: string;
  testcaseSteps?: YunxiaoTestcaseStep[];
}

export interface YunxiaoTestRepo {
  id: string;
  name: string;
  description: string;
  scope: string;
  createdAt: number;
}

export interface YunxiaoTestDirectory {
  id: string;
  name: string;
  parentId: string | null;
}

export interface YunxiaoTestcaseLabel {
  id: string;
  name: string;
  color?: string;
}

export interface YunxiaoTestcaseStep {
  index: number;
  step: string;
  expected: string;
}

export interface YunxiaoTestcaseSummary {
  id: string;
  workitemId: string; // "tc:<testRepoId>:<testcaseId>"
  testRepoId: string;
  customCode: string;
  subject: string;
  directoryId: string;
  directoryName: string;
  assignedToId?: string;
  assignedToName: string;
  priority: string;
  caseType: string;
  labels: YunxiaoTestcaseLabel[];
  createdAt: number;
  updatedAt: number;
  isMine: boolean;
  webUrl?: string;
}

export interface YunxiaoTestcaseDetail extends YunxiaoTestcaseSummary {
  testRepoName?: string;
  preConditionMarkdown: string;
  stepsMode: 'TEXT' | 'STEP';
  stepContentMarkdown: string;
  expectedResultMarkdown: string;
  steps: YunxiaoTestcaseStep[];
  images: YunxiaoImageRef[];
  descriptionMarkdown: string;
}

export interface YunxiaoWorkitemTypeOption {
  id: string;
  name: string;
  categoryId: string;
  defaultType?: boolean;
  enable?: boolean;
}

export interface YunxiaoWorkitemFieldOption {
  id: string;
  value: string;
  displayValue: string;
}

export interface YunxiaoWorkitemField {
  id: string;
  name: string;
  type: string;
  format: string;
  required: boolean;
  showWhenCreate: boolean;
  defaultValue: string;
  options: YunxiaoWorkitemFieldOption[];
}

export interface YunxiaoProjectMember {
  userId: string;
  userName: string;
  roleName?: string;
}

export type YunxiaoWorkitemRelationType =
  | 'ASSOCIATED'
  | 'PARENT'
  | 'SUB'
  | 'DEPEND_ON'
  | 'DEPENDED_BY';

export interface YunxiaoWorkitemBrief {
  id: string;
  serialNumber: string;
  subject: string;
  category: string;
  workitemTypeName: string;
  statusName: string;
}

export interface YunxiaoCreatedBugResult {
  id: string;
  serialNumber: string;
  subject: string;
  webUrl: string;
  spaceId: string;
  profileId?: string;
  orgId?: string;
  mock?: boolean;
  skippedImages?: Array<{ name: string; reason: string }>;
  linkedCount?: number;
  relationWarnings?: Array<{ workitemId: string; label?: string; error: string }>;
  storageWarning?: string;
}
