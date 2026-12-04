import type {
  YunxiaoProject,
  YunxiaoSprint,
  YunxiaoUser,
  YunxiaoWorkitemDetail,
  YunxiaoWorkitemSummary,
} from './types.js';

export const MOCK_USER: YunxiaoUser = {
  id: 'mock-user-1',
  name: '张宝艺 (演示模式)',
  lastOrganization: 'mock-org-1',
};

export const MOCK_PROJECTS: YunxiaoProject[] = [
  {
    id: 'mock-proj-1',
    name: 'General Dashboard (演示)',
    customCode: 'DEMO',
    statusName: '进行中',
  },
];

export const MOCK_SPRINTS: YunxiaoSprint[] = [
  {
    id: 'mock-sprint-1',
    name: 'v2.7：12.30发 (演示)',
    status: 'DOING',
  },
];

export const MOCK_WORKITEMS: YunxiaoWorkitemDetail[] = [
  {
    id: 'mock-wi-1',
    serialNumber: 'DEMO-101',
    subject: 'issue column name 统一',
    category: 'Bug',
    workitemTypeName: '缺陷',
    statusId: '100005',
    statusName: '待处理',
    assignedToId: 'mock-user-1',
    assignedToName: '张宝艺',
    creatorName: '伍瑞冰',
    verifierIds: ['mock-qa-1'],
    verifierNames: ['李文仙'],
    verifierName: '李文仙',
    participantIds: ['mock-user-1', 'mock-qa-1'],
    participantNames: ['张宝艺', '李文仙'],
    priority: '中',
    seriousLevel: '3-一般',
    sprintId: 'mock-sprint-1',
    sprintName: 'v2.7：12.30发 (演示)',
    projectId: 'mock-proj-1',
    projectName: 'General Dashboard (演示)',
    createdAt: Date.now() - 86400_000 * 3,
    updatedAt: Date.now() - 3600_000 * 5,
    isMine: true,
    descriptionMarkdown:
      'Issue 列表页与导出 CSV 中的列名不一致，需要统一为后端约定字段名称，并确保表格筛选与排序正常工作。',
    images: [],
    comments: [
      {
        id: 'mock-c-1',
        content: '请注意同步检查 view detail 抽屉里的列展示名。',
        authorName: '伍瑞冰',
        createdAt: Date.now() - 3600_000 * 12,
        images: [],
      },
    ],
    attachments: [],
    workflowStatuses: [
      { id: '100005', name: '待处理', displayName: '待处理' },
      { id: '100010', name: '处理中', displayName: '处理中' },
      { id: '29', name: '已修复', displayName: '已修复' },
      { id: '100085', name: '已关闭', displayName: '已关闭' },
    ],
  },
  {
    id: 'mock-wi-2',
    serialNumber: 'DEMO-102',
    subject: '【Data Sources】Last Refreshed字段只有failed和running状态需要行高亮展示',
    category: 'Bug',
    workitemTypeName: '缺陷',
    statusId: '100005',
    statusName: '待处理',
    assignedToId: 'mock-user-1',
    assignedToName: '张宝艺',
    creatorName: '李文仙',
    verifierIds: ['mock-qa-1'],
    verifierNames: ['李文仙'],
    verifierName: '李文仙',
    participantIds: ['mock-user-1'],
    participantNames: ['张宝艺'],
    priority: '高',
    seriousLevel: '2-较严重',
    sprintId: 'mock-sprint-1',
    sprintName: 'v2.7：12.30发 (演示)',
    projectId: 'mock-proj-1',
    projectName: 'General Dashboard (演示)',
    createdAt: Date.now() - 86400_000 * 2,
    updatedAt: Date.now() - 3600_000 * 2,
    isMine: true,
    descriptionMarkdown:
      '当前 Data Sources 列表中所有非成功状态都进行了行高亮，需求要求仅对 `failed` 和 `running` 状态进行行高亮提示。',
    images: [],
    comments: [],
    attachments: [],
    workflowStatuses: [
      { id: '100005', name: '待处理', displayName: '待处理' },
      { id: '100010', name: '处理中', displayName: '处理中' },
      { id: '29', name: '已修复', displayName: '已修复' },
    ],
  },
];

export function toSummary(item: YunxiaoWorkitemDetail): YunxiaoWorkitemSummary {
  const {
    descriptionMarkdown: _d,
    descriptionHtml: _h,
    images: _i,
    comments: _c,
    attachments: _a,
    workflowStatuses: _w,
    ...rest
  } = item;
  return rest;
}
