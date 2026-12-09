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
  webUrl?: string;
}

export interface YunxiaoWorkitemDetail extends YunxiaoWorkitemSummary {
  descriptionMarkdown: string;
  descriptionHtml?: string;
  images: YunxiaoImageRef[];
  comments: YunxiaoComment[];
  attachments: YunxiaoAttachment[];
  workflowStatuses: YunxiaoWorkflowStatus[];
}
