import fs from 'node:fs/promises';
import path from 'node:path';
import {
  drawQuestions,
  getBank,
  getBankStats,
  getProgress,
  listBanks,
  recordAnswer,
  saveOrAppendBank,
  updateQuestionProgress,
} from '../shared/store.js';
import {
  getImportSessionAnnotatedDocxPath,
  unpackDocxToSession,
} from '../shared/docx.js';
import {
  buildBankCleaningPrompt,
  buildDiagnosisPrompt,
  buildExplainPrompt,
} from '../shared/prompts.js';
import type { DrawMode } from '../shared/types.js';

interface ParsedArgs {
  positionals: string[];
  flags: Record<string, string | boolean>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const eqIdx = arg.indexOf('=');
      if (eqIdx > -1) {
        flags[arg.slice(2, eqIdx)] = arg.slice(eqIdx + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function printHelp(): void {
  console.log(`QuizFlow CLI — 题库复习与外部 AI / Agent 协作接口

用法: npm run quiz -- <command> [options]

命令:
  banks [--json]
      列出所有本地题库及进度汇总

  stats <bankId> [--json]
      查看题库及各章节的掌握度与错题分布

  list <bankId> [--wrong] [--marked] [--unseen] [--tag <章节>] [--limit <n>] [--json]
      按条件筛选题目（适合 Agent 拉取错题）

  draw <bankId> [--mode random|wrong|marked|unseen|sequential] [--tag <章节>] [--count <n>] [--hide-answer] [--json]
      随机或按模式抽题（--hide-answer 隐藏答案）

  get <bankId> <questionId> [--json]
      查看单题完整内容、作答记录与已保存解析

  prompt <bankId> <questionId>
      输出结构化单题 AI 解析 Prompt（含最近错选信息）

  diagnose <bankId> [--tag <章节>] [--limit <n>] [--json]
      输出错题薄弱点诊断 Prompt（或 --json 原始错题数据）

  set-explanation <bankId> <questionId> (--text "..." | --file <path> | --stdin)
      将外部 AI 生成的解析写回题库进度，Web 端立即可见

  record <bankId> <questionId> --answer <答案> [--mark] [--unmark]
      记录一次作答结果（自动判题并维护错题本）

  schema
      输出供外部 AI 清洗原始题库的标准 JSON Schema 与 Prompt

  extract-docx <filePath> [--json]
      本地解包 .docx / .doc 文档，提取图片并生成带 [[IMG:...]] 与 [#Pxx] 的标注版 Word

  import-json <filePath> [--id <bankId>] [--append]
      校验并导入（或追加）标准 JSON 题库到 data/banks/
`);
}

async function main(): Promise<void> {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  const cmd = positionals[0];

  if (!cmd || cmd === 'help' || flags.help) {
    printHelp();
    return;
  }

  const asJson = Boolean(flags.json);

  if (cmd === 'banks') {
    const banks = await listBanks();
    if (asJson) {
      console.log(JSON.stringify(banks, null, 2));
      return;
    }
    if (banks.length === 0) {
      console.log('暂无题库。可使用 `npm run quiz -- import-json <file>` 导入。');
      return;
    }
    for (const b of banks) {
      console.log(
        `${b.id}  |  ${b.title}  |  总计 ${b.total} 题 · 已刷 ${b.attempted} · 错题 ${b.wrongCount} · 标记 ${b.markedCount} · 正确率 ${b.accuracy}%`,
      );
    }
    return;
  }

  if (cmd === 'stats') {
    const bankId = positionals[1];
    if (!bankId) throw new Error('Missing <bankId>.');
    const summary = await getBankStats(bankId);
    if (!summary) throw new Error(`Bank "${bankId}" not found.`);
    if (asJson) {
      console.log(JSON.stringify(summary, null, 2));
      return;
    }
    console.log(`${summary.title} (${summary.id})`);
    console.log(
      `总计 ${summary.total} 题 | 已刷 ${summary.attempted} | 错题 ${summary.wrongCount} | 标记 ${summary.markedCount} | 正确率 ${summary.accuracy}%`,
    );
    if (summary.chapters.length > 0) {
      console.log('--- 标签分布 ---');
      for (const ch of summary.chapters) {
        console.log(
          `  ${ch.tag.padEnd(6, '　')}  总 ${String(ch.total).padStart(3)}  已刷 ${String(ch.attempted).padStart(3)}  错题 ${String(ch.wrongInBook).padStart(3)}  正确率 ${ch.accuracy}%`,
        );
      }
    }
    return;
  }

  if (cmd === 'list') {
    const bankId = positionals[1];
    if (!bankId) throw new Error('Missing <bankId>.');
    const bank = await getBank(bankId);
    if (!bank) throw new Error(`Bank "${bankId}" not found.`);
    const progress = await getProgress(bankId);

    let items = bank.questions.map((q) => ({
      question: q,
      progress: progress.records[q.id] ?? null,
    }));

    if (flags.wrong) items = items.filter((x) => x.progress?.inWrongBook);
    if (flags.marked) items = items.filter((x) => x.progress?.marked);
    if (flags.unseen) items = items.filter((x) => !x.progress || x.progress.attempts === 0);
    if (typeof flags.tag === 'string') {
      const tag = flags.tag;
      items = items.filter((x) => x.question.tags.includes(tag));
    }
    if (typeof flags.limit === 'string') {
      const n = Number(flags.limit);
      if (n > 0) items = items.slice(0, n);
    }

    if (asJson) {
      console.log(JSON.stringify(items, null, 2));
      return;
    }
    for (const { question, progress: rec } of items) {
      const badges = [
        rec?.inWrongBook ? '[错]' : '',
        rec?.marked ? '[★]' : '',
        rec?.aiExplanation ? '[解]' : '',
        question.answerSource === 'ai' ? '[AI参考]' : '',
      ]
        .filter(Boolean)
        .join('');
      const tagPart = question.tags.length > 0 ? ` (${question.tags.join('/')})` : '';
      console.log(
        `${question.id}${tagPart} ${badges} ${question.stem.slice(0, 60)}`,
      );
    }
    console.log(`共 ${items.length} 题`);
    return;
  }

  if (cmd === 'draw') {
    const bankId = positionals[1];
    if (!bankId) throw new Error('Missing <bankId>.');
    const mode = (typeof flags.mode === 'string' ? flags.mode : 'random') as DrawMode;
    const tags = typeof flags.tag === 'string' ? [flags.tag] : undefined;
    const count = typeof flags.count === 'string' ? Number(flags.count) : 10;
    const hideAnswer = Boolean(flags['hide-answer']);

    const questions = await drawQuestions(bankId, { mode, tags, count });
    const output = hideAnswer
      ? questions.map(({ answer: _a, explanation: _e, ...rest }) => rest)
      : questions;

    if (asJson) {
      console.log(JSON.stringify(output, null, 2));
      return;
    }
    for (let i = 0; i < output.length; i += 1) {
      const q = output[i];
      const tagPart = q.tags.length > 0 ? ` (${q.tags.join('/')})` : '';
      console.log(`\n${i + 1}. [${q.id}]${tagPart} ${q.stem}`);
      if (q.options) {
        for (const opt of q.options) {
          console.log(`   ${opt.key}. ${opt.text}`);
        }
      }
      if (!hideAnswer && 'answer' in q) {
        const aiTag = q.answerSource === 'ai' ? '（AI参考答案，非标答）' : '';
        console.log(`   答案: ${Array.isArray(q.answer) ? q.answer.join(',') : q.answer}${aiTag}`);
      }
    }
    return;
  }

  if (cmd === 'get') {
    const bankId = positionals[1];
    const questionId = positionals[2];
    if (!bankId || !questionId) throw new Error('Usage: get <bankId> <questionId>');
    const bank = await getBank(bankId);
    if (!bank) throw new Error(`Bank "${bankId}" not found.`);
    const question = bank.questions.find((q) => q.id === questionId);
    if (!question) throw new Error(`Question "${questionId}" not found.`);
    const progress = await getProgress(bankId);
    const record = progress.records[questionId] ?? null;

    if (asJson) {
      console.log(JSON.stringify({ question, progress: record }, null, 2));
      return;
    }
    const tagPart = question.tags.length > 0 ? ` (${question.tags.join('/')})` : '';
    console.log(`[${question.id}]${tagPart} ${question.stem}`);
    for (const opt of question.options ?? []) {
      console.log(`  ${opt.key}. ${opt.text}`);
    }
    const aiTag = question.answerSource === 'ai' ? '（AI参考答案，非标答）' : '';
    console.log(`答案: ${Array.isArray(question.answer) ? question.answer.join(', ') : question.answer}${aiTag}`);
    if (record) {
      console.log(
        `记录: 作答 ${record.attempts} 次 | 错 ${record.wrongCount} 次 | 错题本: ${record.inWrongBook ? '是' : '否'} | 标记: ${record.marked ? '是' : '否'}`,
      );
      if (record.aiExplanation) {
        console.log('\n--- 已保存解析 ---\n' + record.aiExplanation);
      }
    }
    return;
  }

  if (cmd === 'prompt') {
    const bankId = positionals[1];
    const questionId = positionals[2];
    if (!bankId || !questionId) throw new Error('Usage: prompt <bankId> <questionId>');
    const bank = await getBank(bankId);
    if (!bank) throw new Error(`Bank "${bankId}" not found.`);
    const question = bank.questions.find((q) => q.id === questionId);
    if (!question) throw new Error(`Question "${questionId}" not found.`);
    const progress = await getProgress(bankId);
    console.log(buildExplainPrompt(question, progress.records[questionId]));
    return;
  }

  if (cmd === 'diagnose') {
    const bankId = positionals[1];
    if (!bankId) throw new Error('Usage: diagnose <bankId> [--tag <章节>] [--limit <n>] [--json]');
    const bank = await getBank(bankId);
    if (!bank) throw new Error(`Bank "${bankId}" not found.`);
    const progress = await getProgress(bankId);
    const tagFilter = typeof flags.tag === 'string' ? flags.tag : null;
    const limit = typeof flags.limit === 'string' ? Number(flags.limit) : 40;

    const wrongItems = bank.questions
      .filter((q) => {
        const rec = progress.records[q.id];
        if (!rec?.inWrongBook) return false;
        if (tagFilter && !q.tags.includes(tagFilter)) return false;
        return true;
      })
      .map((q) => ({ question: q, progress: progress.records[q.id] }))
      .sort((a, b) => b.progress.wrongCount - a.progress.wrongCount)
      .slice(0, limit);

    if (asJson) {
      console.log(JSON.stringify(wrongItems, null, 2));
      return;
    }
    if (wrongItems.length === 0) {
      console.log('当前范围内暂无错题。');
      return;
    }
    console.log(buildDiagnosisPrompt(bank.title, wrongItems));
    return;
  }

  if (cmd === 'set-explanation') {
    const bankId = positionals[1];
    const questionId = positionals[2];
    if (!bankId || !questionId) {
      throw new Error('Usage: set-explanation <bankId> <questionId> (--text "..." | --file <path> | --stdin)');
    }
    let text = '';
    if (typeof flags.text === 'string') {
      text = flags.text;
    } else if (typeof flags.file === 'string') {
      text = await fs.readFile(flags.file, 'utf8');
    } else if (flags.stdin) {
      text = await readStdin();
    } else {
      throw new Error('Provide one of --text, --file, or --stdin.');
    }
    const updated = await updateQuestionProgress(bankId, questionId, { aiExplanation: text.trim() });
    if (asJson) {
      console.log(JSON.stringify(updated, null, 2));
    } else {
      console.log(`已保存解析到 ${bankId}/${questionId} (${text.trim().length} 字)`);
    }
    return;
  }

  if (cmd === 'record') {
    const bankId = positionals[1];
    const questionId = positionals[2];
    if (!bankId || !questionId) throw new Error('Usage: record <bankId> <questionId> --answer <ans>');
    if (typeof flags.answer !== 'string') throw new Error('Missing --answer <value>.');
    const result = await recordAnswer(bankId, questionId, { answer: flags.answer });
    if (flags.mark) await updateQuestionProgress(bankId, questionId, { marked: true });
    if (flags.unmark) await updateQuestionProgress(bankId, questionId, { marked: false });
    if (asJson) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(
        `${result.isCorrect ? '✓ 正确' : '✗ 错误'} | 参考答案: ${Array.isArray(result.correctAnswer) ? result.correctAnswer.join(', ') : result.correctAnswer} | 错题本: ${result.progress.inWrongBook ? '在错题本中' : '未在错题本'}`,
      );
    }
    return;
  }

  if (cmd === 'schema') {
    console.log(buildBankCleaningPrompt());
    return;
  }

  if (cmd === 'extract-docx') {
    const filePath = positionals[1];
    if (!filePath) throw new Error('Usage: extract-docx <filePath> [--json]');
    const buf = await fs.readFile(filePath);
    const session = await unpackDocxToSession(buf, path.basename(filePath));
    const annotatedPath = getImportSessionAnnotatedDocxPath(session.sessionId);
    if (asJson) {
      console.log(JSON.stringify({ ...session, annotatedPath }, null, 2));
    } else {
      console.log(`解包完成: ${session.fileName}`);
      console.log(`  会话 ID   : ${session.sessionId}`);
      console.log(`  段落数    : ${session.paragraphCount}`);
      console.log(`  提取图片  : ${session.images.length} 张（不支持格式: ${session.unsupportedCount}）`);
      console.log(`  文本分批  : ${session.chunks.length} 批`);
      console.log(`  标注版Word: ${annotatedPath}`);
    }
    return;
  }

  if (cmd === 'import-json') {
    const filePath = positionals[1];
    if (!filePath) throw new Error('Usage: import-json <filePath> [--id <bankId>] [--append]');
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (typeof flags.id === 'string') {
      parsed.id = flags.id;
    }
    const mode = flags.append ? 'append' : 'replace';
    const saved = await saveOrAppendBank(parsed, mode);
    console.log(
      `成功${mode === 'append' ? '追加到' : '导入'}题库 "${saved.title}" (${saved.id})，当前共 ${saved.questions.length} 题。`,
    );
    return;
  }

  throw new Error(`Unknown command "${cmd}". Run with --help for usage.`);
}

main().catch((err) => {
  console.error('Error:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
