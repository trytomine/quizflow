import AdmZip from 'adm-zip';
import { saveBank } from '../shared/store.js';
import type { Question, QuestionBank, QuestionOption } from '../shared/types.js';

const DEFAULT_DOCX_PATH = 'D:\\11downloaded\\单选题题库(1).docx';

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)));
}

function extractParagraphsFromDocx(filePath: string): string[] {
  const zip = new AdmZip(filePath);
  const entry = zip.getEntry('word/document.xml');
  if (!entry) {
    throw new Error(`Could not find word/document.xml in ${filePath}`);
  }
  const xml = entry.getData().toString('utf8');
  const paragraphs: string[] = [];

  const pRegex = /<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g;
  let pMatch: RegExpExecArray | null;
  while ((pMatch = pRegex.exec(xml)) !== null) {
    const inner = pMatch[1];
    let text = '';
    const tokenRegex = /<w:t\b[^>]*>([\s\S]*?)<\/w:t>|<w:br\b[^>]*\/>|<w:tab\b[^>]*\/>/g;
    let tMatch: RegExpExecArray | null;
    while ((tMatch = tokenRegex.exec(inner)) !== null) {
      if (tMatch[1] !== undefined) {
        text += decodeXmlEntities(tMatch[1]);
      } else if (tMatch[0].startsWith('<w:br')) {
        text += '\n';
      } else if (tMatch[0].startsWith('<w:tab')) {
        text += ' ';
      }
    }
    const cleaned = text.replace(/\u00a0/g, ' ').trim();
    if (cleaned) {
      paragraphs.push(cleaned);
    }
  }

  return paragraphs;
}

function normalizeWhitespace(s: string): string {
  return s
    .replace(/\u00a0/g, ' ')
    .replace(/\u3000+/g, '  ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\s*\n\s*/g, ' ')
    .trim();
}

function findOptionStart(text: string, letter: string, fromIndex: number): { index: number; contentStart: number } | null {
  const slice = text.slice(fromIndex);

  // Prefer explicit punctuation: A. / A． / A、 (at line start, after space/punctuation, or after non-ASCII char)
  const punctuated = new RegExp(`(?:^|[\\s。！？）\\)"”\\n]|[^\\x00-\\x7F])(${letter})[.．、]\\s*`, 'm');
  const m1 = punctuated.exec(slice);
  if (m1) {
    const letterOffset = m1[0].lastIndexOf(letter);
    const index = fromIndex + m1.index + letterOffset;
    const contentStart = fromIndex + m1.index + m1[0].length;
    return { index, contentStart };
  }

  // Fallback for dotless options at start of line, e.g. "A比资本主义社会高的社会生产力"
  const dotless = new RegExp(`(?:^|\\n)(${letter})(?:\\s+|(?=[^\\x00-\\x7F]))`, 'm');
  const m2 = dotless.exec(slice);
  if (m2) {
    const letterOffset = m2[0].lastIndexOf(letter);
    const index = fromIndex + m2.index + letterOffset;
    const contentStart = fromIndex + m2.index + m2[0].length;
    return { index, contentStart };
  }

  return null;
}

function parseQuestions(fullText: string): Question[] {
  const blocks = fullText
    .split(/(?=^\d+(?:[、.．\s]*【单选题】|、))/m)
    .map((b) => b.trim())
    .filter(Boolean);

  const questions: Question[] = [];
  let lastTag = '导论';

  for (const block of blocks) {
    const headMatch = block.match(/^(\d+)[、.．\s]*(?:【([^】]+)】)?\s*/);
    if (!headMatch) {
      throw new Error(`Failed to parse header in block: ${block.slice(0, 80)}`);
    }
    const num = Number(headMatch[1]);
    const body = block.slice(headMatch[0].length);

    const ansMatch = body.match(/(?:参考答案\s*)?答案[:：]\s*([A-D])/);
    if (!ansMatch || ansMatch.index === undefined) {
      throw new Error(`Question #${num} is missing an answer: ${block.slice(0, 120)}`);
    }
    const answer = ansMatch[1].toUpperCase();

    const tagMatch = body.match(/知识点[:：]\s*([^\n]+)/);
    let tag: string;
    if (tagMatch) {
      tag = tagMatch[1].replace(/\u00a0/g, ' ').trim();
      lastTag = tag;
    } else {
      tag = lastTag;
      console.log(`[info] Question #${num} missing 知识点; inferred "${tag}" from surrounding context.`);
    }

    const beforeAns = body.slice(0, ansMatch.index).trim();
    const posA = findOptionStart(beforeAns, 'A', 0);
    if (!posA) throw new Error(`Question #${num}: could not locate option A in: ${beforeAns}`);
    const posB = findOptionStart(beforeAns, 'B', posA.contentStart);
    if (!posB) throw new Error(`Question #${num}: could not locate option B in: ${beforeAns}`);
    const posC = findOptionStart(beforeAns, 'C', posB.contentStart);
    if (!posC) throw new Error(`Question #${num}: could not locate option C in: ${beforeAns}`);
    const posD = findOptionStart(beforeAns, 'D', posC.contentStart);
    if (!posD) throw new Error(`Question #${num}: could not locate option D in: ${beforeAns}`);

    const stem = normalizeWhitespace(beforeAns.slice(0, posA.index));
    const options: QuestionOption[] = [
      { key: 'A', text: normalizeWhitespace(beforeAns.slice(posA.contentStart, posB.index)) },
      { key: 'B', text: normalizeWhitespace(beforeAns.slice(posB.contentStart, posC.index)) },
      { key: 'C', text: normalizeWhitespace(beforeAns.slice(posC.contentStart, posD.index)) },
      { key: 'D', text: normalizeWhitespace(beforeAns.slice(posD.contentStart).replace(/参考答案\s*$/, '')) },
    ];

    // Integrity assertions
    if (!stem) throw new Error(`Question #${num} has empty stem.`);
    for (const opt of options) {
      if (!opt.text) throw new Error(`Question #${num} option ${opt.key} is empty.`);
      if (/答案[:：]|知识点[:：]/.test(opt.text)) {
        throw new Error(`Question #${num} option ${opt.key} leaked metadata: ${opt.text}`);
      }
    }
    if (/答案[:：]|知识点[:：]/.test(stem)) {
      throw new Error(`Question #${num} stem leaked metadata: ${stem}`);
    }

    questions.push({
      id: `mayuan-${String(num).padStart(3, '0')}`,
      number: num,
      type: 'single_choice',
      stem,
      options,
      answer,
      tags: [tag],
    });
  }

  return questions;
}

async function main(): Promise<void> {
  const docxPath = process.argv[2] ?? DEFAULT_DOCX_PATH;
  const paragraphs = extractParagraphsFromDocx(docxPath);
  const fullText = paragraphs.join('\n');
  const questions = parseQuestions(fullText);

  if (questions.length !== 201) {
    throw new Error(`Expected 201 questions, but parsed ${questions.length}.`);
  }

  const now = new Date().toISOString();
  const bank: QuestionBank = {
    id: 'mayuan-single',
    title: '马克思主义基本原理 · 单选题库',
    description: '由单选题题库(1).docx 清洗导入，覆盖导论及第一至七章，共 201 题。',
    createdAt: now,
    updatedAt: now,
    questions,
  };

  await saveBank(bank);

  const tagCounts = new Map<string, number>();
  for (const q of questions) {
    const t = q.tags[0];
    tagCounts.set(t, (tagCounts.get(t) ?? 0) + 1);
  }

  console.log(`Successfully imported ${questions.length} / 201 questions -> data/banks/mayuan-single.json`);
  console.log('Chapter breakdown:', Object.fromEntries(tagCounts));
}

main().catch((err) => {
  console.error('Import failed:', err);
  process.exit(1);
});
