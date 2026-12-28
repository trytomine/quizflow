import type { Question, QuestionProgress, QuestionType, SplitStrategy } from './types.js';

const TYPE_LABELS: Record<QuestionType, string> = {
  single_choice: '单选题',
  multiple_choice: '多选题',
  true_false: '判断题',
  fill_blank: '填空题',
  short_answer: '简答题',
};

function formatAnswer(ans: string | string[]): string {
  return Array.isArray(ans) ? ans.join('、') : ans;
}

export function buildExplainPrompt(question: Question, progress?: QuestionProgress): string {
  const lines: string[] = [
    '你是一位专业、清晰且善于抓考点的学科辅导老师。请对下面这道复习题给出精炼、准确的中文解析。',
    '',
    `【题型】${TYPE_LABELS[question.type] ?? question.type}`,
    ...(question.tags.length > 0 ? [`【标签】${question.tags.join(' / ')}`] : []),
    `【题干】${question.stem}`,
  ];

  if (question.options && question.options.length > 0) {
    lines.push('【选项】');
    for (const opt of question.options) {
      lines.push(`${opt.key}. ${opt.text}`);
    }
  }

  const isAiAnswer = question.answerSource === 'ai';
  lines.push(
    isAiAnswer
      ? `【AI 预填参考答案（原题无标答，待核验）】${formatAnswer(question.answer)}`
      : `【参考答案】${formatAnswer(question.answer)}`,
  );

  if (question.keyPoints && question.keyPoints.length > 0) {
    lines.push(`【得分要点】${question.keyPoints.join('；')}`);
  }

  const correctStr = formatAnswer(question.answer);
  const lastStr = progress?.lastAnswer ? formatAnswer(progress.lastAnswer) : '';
  if (lastStr && lastStr.toUpperCase() !== correctStr.toUpperCase()) {
    lines.push(`【我的作答】${lastStr}（答错了，请重点分析我为什么容易误选这一项）`);
  }

  lines.push(
    '',
    '请按以下四个小节用简洁的 Markdown 输出，避免空泛套话：',
    '1. **核心考点**：一句话点出本题考查的概念或原理。',
    isAiAnswer
      ? '2. **独立求解与核验**：本题原素材无标答，请先独立推理并明确判断上述 AI 预填答案是否正确；若有误请直接给出更正后的答案与依据。'
      : '2. **正确解析**：说明为什么参考答案成立。',
    '3. **易错辨析**：逐一指出干扰项（尤其是我误选的项）错在哪里、与正解的区别。',
    '4. **记忆口诀**：给出一句好记的关键词锚点或对比口诀。',
  );

  return lines.join('\n');
}

export function buildShortAnswerGradePrompt(question: Question, userAnswer: string): string {
  const isAiAnswer = question.answerSource === 'ai';
  const lines: string[] = [
    isAiAnswer
      ? '你是一位严谨但友善的阅卷老师。本题原素材未附官方标准答案，以下参考答案由 AI 生成，请结合学科专业知识综合批改我的主观题作答，不必机械拘泥于参考答案的字面表述。'
      : '你是一位严谨但友善的阅卷老师。请对照参考答案与得分要点，批改我的主观题作答。',
    '',
    ...(question.tags.length > 0 ? [`【标签】${question.tags.join(' / ')}`] : []),
    `【题目】${question.stem}`,
    isAiAnswer
      ? `【AI 生成参考答案（非官方标答，仅供参考）】${formatAnswer(question.answer)}`
      : `【参考答案】${formatAnswer(question.answer)}`,
  ];

  if (question.keyPoints && question.keyPoints.length > 0) {
    lines.push(`【得分要点】${question.keyPoints.join('；')}`);
  }

  lines.push(
    `【我的作答】${userAnswer.trim() || '（未作答）'}`,
    '',
    '请用简洁的 Markdown 输出：',
    '1. **掌握评估**：给出「掌握 / 模糊 / 不会」三档建议及预估得分（如 8/10）。',
    '2. **已答对的要点**：简要肯定我答中了哪些关键词。',
    '3. **遗漏或偏差点**：明确指出漏掉了哪些核心采分点或表述不准确之处。',
    '4. **高分记忆版**：给出一份更精炼、考场可直接套用的背诵骨架。',
  );

  return lines.join('\n');
}

export function buildDiagnosisPrompt(
  bankTitle: string,
  wrongItems: Array<{ question: Question; progress: QuestionProgress }>,
): string {
  const lines: string[] = [
    `你是一位高效的备考诊断专家。以下是我在题库《${bankTitle}》中整理的错题清单（共 ${wrongItems.length} 题）。`,
    '请基于这些错题，帮我输出一份直击要害的**薄弱知识点诊断与冲刺复习建议**。',
    '',
  ];

  const grouped = new Map<string, Array<{ question: Question; progress: QuestionProgress }>>();
  for (const item of wrongItems) {
    const tag = item.question.tags[0] ?? '综合';
    const arr = grouped.get(tag) ?? [];
    arr.push(item);
    grouped.set(tag, arr);
  }

  for (const [tag, items] of grouped.entries()) {
    lines.push(`### ${tag}（${items.length} 题）`);
    for (const { question, progress } of items) {
      const wrongAns = progress.lastAnswer ? ` | 最近错选：${formatAnswer(progress.lastAnswer)}` : '';
      const aiNote = question.answerSource === 'ai' ? '（AI参考答案）' : '';
      lines.push(
        `- [${question.id}] ${question.stem}（正解：${formatAnswer(question.answer)}${aiNote}${wrongAns} | 错 ${progress.wrongCount} 次）`,
      );
      if (question.options && question.options.length > 0) {
        const optLine = question.options.map((o) => `${o.key}.${o.text}`).join(' / ');
        lines.push(`  选项：${optLine}`);
      }
    }
    lines.push('');
  }

  lines.push(
    '请用清晰的 Markdown 输出：',
    '1. **高频失分模块**：按严重程度排序我的薄弱知识点与核心概念。',
    '2. **常见思维误区**：从我的错选模式里总结 2-4 个最容易踩的坑（例如概念混淆、关键词漏看）。',
    '3. **易混概念对比表**：把错题里反复出现的相关概念做成简洁对照表。',
    '4. **下一步复习动作**：给出 3 条具体、可立刻执行的复习建议。',
  );

  return lines.join('\n');
}

export interface CleaningPromptOptions {
  mode?: 'annotated_docx' | 'pdf_slice' | 'text_chunk' | 'general';
  fileName?: string;
  chunkIndex?: number;
  totalChunks?: number;
  chunkText?: string;
  splitMode?: SplitStrategy;
  batchSize?: number;
  partCount?: number;
  hasSeparateAnswers?: boolean;
  isCombinedPdf?: boolean;
  answerFileName?: string;
  batchLabel?: string;
  questionPageRange?: string;
  answerPageRange?: string;
  detectedFigureCount?: number;
  annotateFigures?: boolean;
}

function buildSeparateAnswerRule(opts: CleaningPromptOptions): string {
  if (!opts.hasSeparateAnswers) return '';
  const layoutDesc = opts.isCombinedPdf
    ? `本 PDF 是**题答合体切片**：前半部分为题目页（右上角标 \`[#Page N]\`），中间有一页 \`PART 2 : REFERENCE ANSWERS\` 分隔页，后半部分为对应的参考答案页（右上角标 \`[Ans P#]\`）。`
    : opts.answerFileName
      ? `题目与参考答案位于**两份独立附件**中：题目在《${opts.fileName ?? '题目文件'}》，标准答案在《${opts.answerFileName}》。`
      : '题目与参考答案处于分离状态（如分属两份文件或题在前、答在后）。';

  return [
    '',
    '### 题答分离对齐规则（非常重要）',
    `- ${layoutDesc}`,
    '- 请**严格按「章节 → 题型大题（如一、填空 / 二、选择 / 三、计算…）→ 小题号」**逐一配对题目和答案，切勿跨大题串行。',
    '- **特别防备选择题连写答案字符串**（如 `BABAC BBADC BCCAA ADAA`）：请按每 5 题一组（1–5、6–10、11–15…）仔细核对序号与总数，确保每一题的选项字母 100% 准确无错位。',
    '- **计算题 / 综合应用题 / 证明题 / 简答题**：请将答案部分给出的**完整标准解答与推导步骤**写入 `answer`（数学公式用 `$...$` / `$$...$$` 排版清晰），并在 `keyPoints` 中提炼 2–4 条关键解题思路或采分点。',
    '- 若参考答案页来自截图或图片（可能含紧凑排版或手写公式），请仔细核对图片中的题号、选项字母与数学符号，避免错行或漏读。',
    '- 凡是成功匹配到官方参考答案的题目，统一标 `"answerSource": "official"`；仅当某题在答案部分确实缺失、必须由你推算补全时，才标 `"answerSource": "ai"`。',
  ].join('\n');
}

function buildSplitRule(opts: CleaningPromptOptions): string {
  if (opts.splitMode === 'single') {
    return '请**一次性完整输出全部题目**，不要省略或分批；并在 JSON 顶层标注 `"hasMore": false`。';
  }
  if (opts.splitMode === 'by_size') {
    const size = Math.max(5, Math.floor(opts.batchSize ?? 40));
    return `请按**每批约 ${size} 题**分批输出：本次先输出第 1 批（前 ${size} 题），并在 JSON 顶层标注 \`"hasMore": true\`（若本次已全部输出完则标 \`false\`）；之后我发送「继续」时再紧接其后输出下一批，切勿重复或漏题。`;
  }
  if (opts.splitMode === 'by_parts') {
    const parts = Math.max(2, Math.floor(opts.partCount ?? 2));
    return `请将全部题目**大致均分为 ${parts} 批**依次输出：本次先输出第 1 / ${parts} 批，并在 JSON 顶层标注 \`"hasMore": true\`（最后一批标 \`false\`）；之后我发送「继续」时再紧接其后输出下一批，切勿重复或漏题。`;
  }
  return '如果题目较少，请一次性完整输出并在 JSON 顶层标注 `"hasMore": false`；如果篇幅很长易被截断，可分批输出并标注 `"hasMore": true`，等待我发送「继续」输出下一批。';
}

const SCHEMA_EXAMPLE = JSON.stringify(
  {
    title: '课程复习题库',
    description: '可选简介',
    questions: [
      {
        id: 'q-001',
        number: 1,
        type: 'single_choice',
        stem: '如图所示电路中，总电流为（ ）。\n[[IMG:img_01]]',
        options: [
          { key: 'A', text: '1A' },
          { key: 'B', text: '2A' },
          { key: 'C', text: '3A' },
          { key: 'D', text: '4A' },
        ],
        answer: 'B',
        answerSource: 'official',
        tags: ['第一章'],
        source: { location: 'P12' },
      },
      {
        id: 'q-002',
        number: 2,
        type: 'multiple_choice',
        stem: '以下属于基本特征的有（ ）。',
        options: [
          { key: 'A', text: '特征一' },
          { key: 'B', text: '特征二' },
          { key: 'C', text: '特征三' },
        ],
        answer: ['A', 'C'],
        source: { location: 'P18' },
      },
      {
        id: 'q-003',
        number: 3,
        type: 'true_false',
        stem: '示例判断题陈述（原素材无答案时由 AI 补全）。',
        answer: 'T',
        answerSource: 'ai',
        source: { location: 'P25' },
      },
      {
        id: 'q-004',
        number: 4,
        type: 'fill_blank',
        stem: '示例填空题：第一空是____，第二空是____。',
        answer: ['答案一|同义词', '答案二'],
        source: { location: 'P30' },
      },
      {
        id: 'q-005',
        number: 5,
        type: 'short_answer',
        stem: '简述核心原理。',
        answer: '完整参考答案内容...',
        keyPoints: ['得分要点1', '得分要点2'],
        source: { location: 'P36' },
      },
    ],
  },
  null,
  2,
);

export function buildBankCleaningPrompt(opts: CleaningPromptOptions = {}): string {
  const mode = opts.mode ?? 'general';

  if (mode === 'pdf_slice') {
    const fileNote = opts.fileName ? `我上传的 PDF《${opts.fileName}》` : '我上传的 PDF 文档';
    const scopeParts: string[] = [];
    if (opts.batchLabel) scopeParts.push(`范围：${opts.batchLabel}`);
    if (opts.questionPageRange) scopeParts.push(`题目页 ${opts.questionPageRange}`);
    if (opts.answerPageRange) scopeParts.push(`答案页 ${opts.answerPageRange}`);
    const scopeNote = scopeParts.length > 0 ? `（${scopeParts.join('，')}）` : '';

    return [
      `请直接阅读${fileNote}${scopeNote}中的页面视觉内容，将其中的全部题目清洗并转换为严格的 QuizFlow JSON 格式。`,
      '',
      '### 关键规则（非常重要）',
      `1. **只输出合法 JSON**（用 \`\`\`json 代码块包裹），不要包含多余说明文字。${buildSplitRule(opts)}`,
      '2. **数学公式统一写标准 LaTeX（不要当图片！）**：',
      '   - 所有数学公式、分式、极限、积分、根号、上下标、希腊字母、向量、矩阵、分段函数与区间，请直接识别为标准 LaTeX：行内公式用 `$...$`，独立大公式用 `$$...$$`。',
      '   - 在 JSON 字符串中请对反斜杠双写转义（例如 `"\\\\lim_{x\\\\to 0}\\\\frac{\\\\sin 2x}{\\\\tan 2x}"`）。',
      '   - **绝对不要**把数学公式标成 `[[IMG:TODO:...]]`。',
      opts.annotateFigures === false
        ? '3. **真正的几何图/坐标系/函数示意图**：仅当题目确实依赖示意图（如“如图 1”、“如下图”、旋转体阴影图、积分路径图、电路图等）时，在 `stem` 对应位置写入 `[[IMG:TODO: 第X页 图Y 简述]]`（例如 `[[IMG:TODO: 第27页 图1 摆线示意图]]`），方便导入后在 QuizFlow 内直接框选原页裁剪补图。'
        : opts.detectedFigureCount !== undefined && opts.detectedFigureCount === 0
          ? [
              '3. **真正的几何图/坐标系/电路图/函数示意图（支持页边标尺自动裁图）**：',
              '   - 切片 PDF 四周页边距已印有 `0–100` 百分比刻度尺（横向从左到右 0–100，纵向从上到下 0–100）。',
              '   - 当题目依赖示意图时，请对照页边刻度尺，在 `stem`（或对应字段）写入 `[[IMG:CROP: P页码 x1,y1,x2,y2 图简述]]`（例如 `[[IMG:CROP: P3 70,58,95,77 图1-2]]`，`x1,y1` 为左上角、`x2,y2` 为右下角），导入后 QuizFlow 会自动从原页裁图并支持微调。',
              '   - 若实在无法估计坐标，再退回写 `[[IMG:TODO: 第X页 简述]]`。',
            ].join('\n')
          : [
              '3. **真正的几何图/坐标系/电路图/函数示意图（支持自动挂图 + 标尺兜底）**：',
              '   - **优先引用已标注图号 `[#F1]`**：切片 PDF 中 QuizFlow 已自动为大多数示意图画了蓝色虚线框并贴上 `[#F1]`、`[#F2]`… 标签。题目依赖该图时，只需在 `stem`（或对应字段）写入 `[[IMG:F1]]`（跨页引用也直接写对应 `[#Fn]`），导入后系统会自动从无框原页高清裁切绑定！**切勿把 `[#F1]` 留在正文文本里**。',
              '   - **未加框图的坐标兜底**：若某张示意图**没有**蓝色虚线框（如扫描件或漏检图），请对照页面四边 `0–100` 百分比刻度尺，写入 `[[IMG:CROP: P页码 x1,y1,x2,y2 图简述]]`（如 `[[IMG:CROP: P3 70,58,95,77 图1-2]]`），系统将自动按框初裁并支持微调；实在无法判断坐标再写 `[[IMG:TODO: 第X页 简述]]`。',
            ].join('\n'),
      '4. **保留页码溯源**：题目页右上角有 `[#Page N]` 页码标号（例如 `[#Page 27]`）。请在每道题的 `"source": { "location": "Page 27" }` 中填入该题所在页码；不要把 `[#Page N]` 留在 `stem` 正文里。',
      '5. **支持 5 种题型 (`type`)**：',
      '   - `single_choice`（单选）：`options` 为 `[{ "key": "A", "text": "..." }]`，`answer` 为大写字母如 `"B"`。',
      '   - `multiple_choice`（多选）：`answer` 为字母数组如 `["A", "C"]`。',
      '   - `true_false`（判断）：`answer` 为 `"T"`（正确）或 `"F"`（错误），无需写 `options`。',
      '   - `fill_blank`（填空）：单空用字符串，多空用数组 `["空1", "空2"]`（数学公式同样用 `$...$`）。',
      '   - `short_answer`（计算/应用/证明/简答）：无需 `options`，请把**完整标准解答与推导过程**直接放入 `answer`（便于刷题时一眼对照步骤），并用 `keyPoints` 提炼 2–4 条关键思路。',
      '6. **标注答案来源 (`answerSource`)**：有明确官方参考答案时填 `"answerSource": "official"`；若原素材完全没有答案、由你代为推算补全，**必须**标注 `"answerSource": "ai"`。',
      '7. **`tags` 为可选字段**：仅当原 PDF 本身带有明确章节标题（如「第一章 函数与极限」）时填写章节名；**禁止**把题型名（如「填空题」「选择题」「计算题」「证明题」「简答题」）写入 `tags`，无明确章节时直接省略或填 `[]`。',
      buildSeparateAnswerRule(opts),
      '',
      '### 目标 JSON 格式示例',
      '```json',
      SCHEMA_EXAMPLE,
      '```',
    ]
      .filter((line) => line !== undefined)
      .join('\n');
  }

  if (mode === 'annotated_docx') {
    const fileNote = opts.fileName ? `我上传的标注版 Word 文档《${opts.fileName}》` : '我上传的标注版 Word 文档';
    return [
      `请将${fileNote}中的所有题目清洗并转换为严格的 QuizFlow JSON 格式。`,
      '',
      '### 关键规则（非常重要）',
      `1. **只输出合法 JSON**（用 \`\`\`json 代码块包裹），不要包含多余说明文字。${buildSplitRule(opts)}`,
      '2. **严格保留图片标记**：文档正文里已经自动标注了 `[[IMG:img_01]]`、`[[IMG:img_02]]` 等纯文本图片编号。请将它们**原样保留**在对应题目的 `stem`、`options[].text`、`answer` 或 `explanation` 中，**绝对不要删除、改名或遗漏**！',
      '3. **保留段落溯源编号**：文档每段开头有 `[#P12]` 这样的段落号。请在每道题的 `"source": { "location": "P12" }` 中填上该题起始段落号，方便出错时回查原文；不要把 `[#P12]` 留在 `stem` 正文里。',
      '4. **支持 5 种题型 (`type`)**（若含数学公式请用 `$...$` / `$$...$$` LaTeX 表示）：',
      '   - `single_choice`（单选）：`options` 为 `[{ "key": "A", "text": "..." }]`，`answer` 为大写字母如 `"B"`。',
      '   - `multiple_choice`（多选）：`answer` 为字母数组如 `["A", "C"]`。',
      '   - `true_false`（判断）：`answer` 为 `"T"`（正确）或 `"F"`（错误），无需写 `options`。',
      '   - `fill_blank`（填空）：单空用字符串，多空用数组 `["空1", "空2"]`（同义答案可用 `|` 分隔）。',
      '   - `short_answer`（简答/论述/计算/证明）：无需 `options`，`answer` 放入完整参考答案/解答步骤，建议提取 `keyPoints` 得分要点数组。',
      '5. **标注答案来源 (`answerSource`)**：如果原素材明确给出了标准答案，填 `"answerSource": "official"`（或省略）；**如果原素材没有提供答案**，你可以结合专业知识补全参考答案，但**必须**在该题上标注 `"answerSource": "ai"`，以便用户知晓该答案由 AI 推算生成、可能存在误差。',
      '6. 自动修复粘连换行、多余空格与标点问题，为每道题分配唯一 `id`。`tags` 为**可选字段**：仅当原素材自带明确章节/单元标题（如「导论」「第一章」）时填写；**禁止**把题型名（如「单项选择题」「判断题」「填空题」「简答题」「论述题」）写入 `tags`，也**不要**在原素材无明确章节时臆造零散知识点标签（直接省略 `tags` 或填 `[]`）。',
      buildSeparateAnswerRule(opts),
      '',
      '### 目标 JSON 格式示例',
      '```json',
      SCHEMA_EXAMPLE,
      '```',
    ].join('\n');
  }

  if (mode === 'text_chunk') {
    const batchHeader =
      opts.chunkIndex && opts.totalChunks
        ? `（第 ${opts.chunkIndex} / ${opts.totalChunks} 批，请只转换本批内的完整题目，不要省略任何一题）`
        : '';
    return [
      `请将下方原始题库片段清洗并转换为严格的 QuizFlow JSON 格式${batchHeader}。`,
      '',
      '### 关键规则',
      '- **只输出一个合法 JSON 对象**（用 ```json 代码块包裹），包含 `questions` 数组即可（也可带 `id`/`title`），不要输出额外解释。',
      '- **严格保留图片标记**：文中 `[[IMG:img_01]]` 等占位符请**原样保留**在对应题目的 `stem` / `options[].text` / `answer` / `explanation` 中，绝不删改。',
      '- **保留溯源段落号**：将每道题开头的 `[#P12]` 写入该题的 `"source": { "location": "P12" }`，并从 `stem` 中去掉 `[#P12]`。',
      '- 支持题型：`single_choice`、`multiple_choice`、`true_false`（`answer`: `"T"`/`"F"`）、`fill_blank`（多空用字符串数组）、`short_answer`（可附 `keyPoints`）。',
      '- **标注答案来源 (`answerSource`)**：原素材自带标答填 `"answerSource": "official"`（或省略）；若原素材无答案、由你代为补全参考答案，**必须**标注 `"answerSource": "ai"`。',
      '- **`tags` 为可选字段**：仅当原素材自带明确章节/单元标题（如「导论」「第一章」）时填写；**禁止**把题型名（如「单项选择题」「判断题」「填空题」「简答题」「论述题」）写入 `tags`，也**不要**在原素材无明确章节时臆造零散知识点标签（直接省略 `tags` 或填 `[]`）。',
      '',
      '### JSON 结构示例',
      '```json',
      SCHEMA_EXAMPLE,
      '```',
      '',
      '### 本批原始题库内容',
      opts.chunkText ?? '',
    ].join('\n');
  }

  return [
    '请将我提供给你的原始题库内容清洗并转换为严格的 QuizFlow JSON 格式。',
    '',
    '### 输出要求',
    `- **只输出一个合法的 JSON 对象**（可用 \`\`\`json 代码块包裹），不要包含任何多余解释文字。${buildSplitRule(opts)}`,
    '- 支持的 `type`：`single_choice`（单选）、`multiple_choice`（多选）、`true_false`（判断，答案 `"T"`/`"F"`）、`fill_blank`（填空，多空用数组）、`short_answer`（简答/论述，可附 `keyPoints`）。',
    '- 如果文中已有 `[[IMG:img_01]]` 标记，请原样保留在对应位置；如果题目依赖原图（如“如图所示”）但当前文本里没有图片编号，请在对应位置写上 `[[IMG:TODO: 图片简述]]`，方便导入后一键粘贴截图。',
    '- 如果文本中有 `[#P12]` 段落编号，请写入该题 `"source": { "location": "P12" }` 并从 `stem` 中移除。',
    '- 修复所有粘连换行、多余空格、乱码标点问题，每道题必须有唯一 `id`、`stem`、`answer`。',
    '- **`tags` 为可选字段**：仅当原素材自带明确章节/单元标题（如「导论」「第一章」）时填写；**禁止**把题型名（如「单项选择题」「判断题」「填空题」「简答题」「论述题」）写入 `tags`，也**不要**在原素材无明确章节时臆造零散知识点标签（直接省略 `tags` 或填 `[]`）。',
    '- **标注答案来源 (`answerSource`)**：原素材有标准答案填 `"answerSource": "official"`（或省略）；如果原素材**没有提供答案**，你可以补全参考答案，但**必须**标注 `"answerSource": "ai"`，提醒用户该答案由 AI 生成而非标准答案。',
    '- 若题目含数学公式，请统一用标准 LaTeX（`$...$` / `$$...$$`）表示，JSON 字符串内反斜杠双写转义。',
    buildSeparateAnswerRule(opts),
    '',
    '### 目标 JSON Schema 示例',
    '```json',
    SCHEMA_EXAMPLE,
    '```',
    '',
    '下面是我要清洗的原始题库内容：',
    '（在此粘贴原始题目文本）',
  ].join('\n');
}

export function buildAnswerBackfillPrompt(opts: {
  bankTitle: string;
  questions: Array<{ id: string; number?: number; type: QuestionType; stem: string }>;
  answerFileName?: string;
}): string {
  const srcNote = opts.answerFileName
    ? `我附带的官方答案文件《${opts.answerFileName}》`
    : '我提供的官方参考答案（附件或下方粘贴的文本）';

  const indexLines = opts.questions.map((q, i) => {
    const cleanStem = q.stem
      .replace(/\[\[IMG:[^\]]+\]\]/g, '[图]')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 48);
    const numLabel = q.number !== undefined ? `#${q.number}` : `#${i + 1}`;
    const typeLabel = TYPE_LABELS[q.type] ?? q.type;
    return `- [${q.id}] ${numLabel} (${typeLabel}) ${cleanStem}`;
  });

  return [
    `请根据${srcNote}，为题库《${opts.bankTitle}》中的以下 ${opts.questions.length} 道题匹配官方标准答案，并**只输出极简答案补丁 JSON**（不要复述题干和选项）。`,
    '',
    '### 匹配与输出规则',
    '1. **只输出合法 JSON**（用 ```json 代码块包裹），顶层为 `{"answers": [...]}`。',
    '2. 每条记录必须保留原题 `id`，并按题型填写 `answer`：',
    '   - `single_choice`：大写字母如 `"B"`；`multiple_choice`：字母数组如 `["A","C"]`；`true_false`：`"T"` 或 `"F"`。',
    '   - `fill_blank`：单空字符串，多空数组 `["空1","空2"]`。',
    '   - `short_answer`（计算/应用/证明/简答）：把官方答案中的**完整解答步骤**写入 `answer`，并可选提炼 `keyPoints` 数组。',
    '3. 若答案含数学公式，请统一使用标准 LaTeX（`$...$` / `$$...$$`），JSON 内反斜杠双写转义。',
    '4. 遇到连写选择题答案（如 `BABAC BBADC`）请按每 5 题一组仔细核对序号，严禁错位。',
    '5. **未在答案素材中找到对应答案的题目请直接跳过（不要臆测编造）**。',
    '',
    '### 输出格式示例',
    '```json',
    JSON.stringify(
      {
        answers: [
          { id: 'q-001', answer: 'B', explanation: '可选简短解析' },
          {
            id: 'q-015',
            answer: '完整标准解答过程（含 $LaTeX$ 公式）...',
            keyPoints: ['关键步骤1', '关键步骤2'],
          },
        ],
      },
      null,
      2,
    ),
    '```',
    '',
    `### 待匹配题目清单（共 ${opts.questions.length} 题）`,
    ...indexLines,
  ].join('\n');
}
