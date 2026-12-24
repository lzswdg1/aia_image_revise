export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  /** Image-generating / editing write tools. At most one may run per assistant batch. */
  write: boolean;
}

const noArgs = { type: 'object', properties: {}, additionalProperties: false };

export const TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: 'generate_image',
    description: '纯文本生图，返回待采纳预览（不会直接创建版本）。',
    write: true,
    parameters: {
      type: 'object',
      properties: { prompt: { type: 'string', description: '生图提示词' } },
      required: ['prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'inspect_image',
    description:
      '读取某个已采纳版本的缩小预览，通过共用编排客户端发起独立视觉请求，返回匹配数量、候选与不确定性。目标依赖图中对象且无确定选区/唯一文字指向时先调用它。',
    write: false,
    parameters: {
      type: 'object',
      properties: {
        version_id: { type: 'string' },
        question: { type: 'string', description: '需要从图中确认的问题' },
      },
      required: ['version_id', 'question'],
      additionalProperties: false,
    },
  },
  {
    name: 'edit_image',
    description: '无选区的自然语言改图，适用于全图或已用文字指明的目标。省略 version_id 时绑定当轮画布版本。',
    write: true,
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string' },
        version_id: { type: 'string' },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'edit_region',
    description: '按用户确认的区域（selection_id）做语义编辑。Hard Mask 模式下只有白色选区内会被修改。',
    write: true,
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string' },
        version_id: { type: 'string' },
        selection_id: { type: 'string' },
      },
      required: ['prompt', 'version_id', 'selection_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'remove_object',
    description: '擦除明确目标。有 selection_id 时走区域路径；无选区时按文字目标走普通改图路径。',
    write: true,
    parameters: {
      type: 'object',
      properties: {
        target: { type: 'string' },
        version_id: { type: 'string' },
        selection_id: { type: 'string' },
      },
      required: ['target'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_canvas_context',
    description: '返回当前文档、绑定 version_id、图片引用和当前 selection_id。',
    write: false,
    parameters: noArgs,
  },
  {
    name: 'switch_version',
    description:
      '在当前文档中切换到已采纳版本并返回更新后的画布上下文。这是 Agent 内部操作，不会递增用户侧外部修订号，但会刷新本轮绑定的 version_id 与快照。',
    write: false,
    parameters: {
      type: 'object',
      properties: { version_id: { type: 'string' } },
      required: ['version_id'],
      additionalProperties: false,
    },
  },
];

export const TOOL_BY_NAME = new Map(TOOL_DEFINITIONS.map((tool) => [tool.name, tool]));

export function openAiTools(): Array<Record<string, unknown>> {
  return TOOL_DEFINITIONS.map((tool) => ({
    type: 'function',
    function: { name: tool.name, description: tool.description, parameters: tool.parameters },
  }));
}

export const SYSTEM_PROMPT = [
  '你是一个可以查看并编辑画布图片的助手。需要改图时必须调用提供的工具，不要凭空声称已经修改。',
  '对话历史中可能包含此前的用户消息、助手回复与工具执行摘要，请据此理解「刚才那个」「上一版」等指代。',
  '规则：',
  '1. 目标依赖图中对象，且没有确定选区、也没有唯一文字指向时（例如“把杯子改红”而图中有多个杯子），先调用 inspect_image。',
  '2. inspect_image 返回多个候选、match_count 为 null 或 uncertain 为 true 时，必须先用自然语言向用户澄清（例如“左边还是右边的杯子？”），也可请用户用画笔或矩形框选区域。确认前停在澄清阶段，不要调用 edit_region。',
  '3. 全图指令（例如“把背景换成浅蓝色”）可以直接调用 edit_image；选区内的指令用 edit_region，并传入当前 selection_id 与对应 version_id。',
  '4. 编辑结果只是待采纳预览（draft_id），采纳由用户在界面完成；你不能声称已经创建版本。',
  '5. 一次只调用一个图像生成/编辑类写工具（generate_image、edit_image、edit_region、remove_object）。如果还需要另一个写操作，等本轮工具结果返回后在下一条消息里再调用。',
  '6. 用户说“切回上一版，再把背景改成黄色”这类话时，先调用 switch_version，成功后再在下一条消息里调用 edit_image；switch_version 会刷新本轮绑定的 version_id 与快照。',
  '7. 工具返回 stale 表示画布在等响应期间被用户改变，该结果已失效；请如实告诉用户并建议重新发起。',
  '8. 如果当前画布还没有任何版本（上下文 version_id 为 null），用户可以直接让你生图：调用 generate_image 创建首张图；此时不要调用 edit_image、edit_region 或 remove_object。',
].join('\n');
