const { OpenAI } = require("openai");
const Vocab = require("../models/Vocab");

// --- CONFIGURATION ---
const PRIMARY_MODEL = process.env.TRANSLATION_MODEL || "deepseek/deepseek-v4-flash-0731";
// Used only for lines the primary model fails to deliver
const FALLBACK_MODEL = process.env.TRANSLATION_FALLBACK_MODEL || "google/gemini-3.8-flash";
// "none" is fastest. Try "low" and compare the output on a few chapters.
const PROSE_REASONING = process.env.TRANSLATION_REASONING || "none";
// Second pass that compares the English with the Chinese and fixes serious errors
const REVIEW = (process.env.TRANSLATION_REVIEW || process.env.TRANSLATION_GRAMMAR_CHECK) !== "off";
const CHUNK_CHARS = 2500;
const CONCURRENCY = 4;
const CONTEXT_LINES = 6;

const openai = new OpenAI({
	baseURL: "https://openrouter.ai/api/v1",
	apiKey: process.env.OPENROUTER_API_KEY,
	maxRetries: 2, // the SDK backs off on 429 / 5xx / network errors
	timeout: 120000,
});

// --- TEXT HELPERS ---
const CJK = /[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff]/;
const CJK_ALL = new RegExp(CJK.source, "g");

const escapeRegex = (str) => (typeof str === "string" ? str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : "");

const toLines = (text) => (text || "").split(/\n+/).map((l) => l.trim()).filter(Boolean);

const SCENE_BREAK = "***";

// Some source sites split a paragraph in the middle of a censored word and put the pieces in
// REVERSE order (the end of the paragraph comes first). Rejoin them, but only when the
// two edges really form one of these words, so ordinary lines are never touched.
const SPLIT_WORDS = new Set([
	"賣淫", "卖淫", "嫖娼", "妓女", "乳房", "乳頭", "乳头", "強姦", "强奸", "性交", "性愛", "性爱",
	"做愛", "做爱", "陰道", "阴道", "陰莖", "阴茎", "裸體", "裸体", "吸毒", "毒品", "自殺", "自杀",
]);
const LINE_END = /[。！？!?….~～」』”’"'）)】\]：:；;，,—*]$/;

const rejoinSplitParagraphs = (lines) => {
	const out = [];
	const joins = (a, b) => Boolean(a && b) && !LINE_END.test(a) && SPLIT_WORDS.has(a.slice(-1) + b[0]);
	for (let i = 0; i < lines.length; i++) {
		let line = lines[i];
		if (joins(line, out[out.length - 1])) {
			// Reversed: keep taking earlier pieces until the paragraph ends properly
			do line += out.pop(); while (out.length && !LINE_END.test(line) && out[out.length - 1] !== SCENE_BREAK);
		} else if (joins(line, lines[i + 1])) {
			line += lines[++i];
		}
		out.push(line);
	}
	return out;
};

// One break between scenes, none at the edges
const tidySceneBreaks = (lines) =>
	lines.filter((l, i) => l !== SCENE_BREAK || (i > 0 && i < lines.length - 1 && lines[i + 1] !== SCENE_BREAK));

// Whole lines of site promotion ("remember this site's address..."), never lines of dialogue
const SITE_PROMO = /^(?![^\n]*[“”「」『』"])[^\n]{0,40}(本站|本[书書](最新|首[发發])|手[机機](版|用[户戶]))[^\n]{0,40}(域名|[网網]址|地址|[阅閱][读讀]|更新|首[发發]|收藏)[^\n]{0,40}$/gm;

const sanitizeChineseText = (text) =>
	(text || "")
		.replace(/\r/g, "")
		.replace(/[\u200B-\u200D\uFEFF]/g, "")
		.replace(/(https?:\/\/|www\.)[^\s\u3000-\u9fff\uff00-\uffef]+/gi, "")
		.replace(/[a-z0-9-]+(\.[a-z0-9-]+)*\.(com|net|org|cc|info|xyz|top|vip)\b/gi, "")
		.replace(/69[书書]吧|69shuba/gi, "")
		.replace(SITE_PROMO, "")
		.replace(/[（(]本章完[）)]/g, "")
		.replace(/^\s*正文完\s*$/gm, "")
		.replace(/^\s*[—–\-_=]{2,}\s*$/gm, SCENE_BREAK)
		.trim();

// Author notes are only looked for in the closing lines, and only at the START of a line,
// so dialogue such as "请把车票给我" is never touched.
const NOTE_START = /^[（(【\[]?\s*(作者有[话話]|作者的[话話]|作者留言|作者菌|ps[:：.]|求(月票|推[荐薦]票|收藏|追[读讀]|[订訂][阅閱]|打[赏賞])|感[谢謝].{0,30}(月票|推[荐薦]票|打[赏賞]|盟主))/i;

const removeAuthorNotes = (text) => {
	const lines = toLines(text);
	const tailStart = Math.max(1, lines.length - Math.max(5, Math.ceil(lines.length * 0.15)));
	const cut = lines.findIndex((l, i) => i >= tailStart && NOTE_START.test(l));
	return (cut === -1 ? lines : lines.slice(0, cut)).join("\n");
};

const normalizeChapterInput = (title, content) => {
	let out = (content || "").trim();
	// Only drop a repeated title when it sits on its own line
	if (title) out = out.replace(new RegExp(`^${escapeRegex(title.trim())}[ \\t]*(\\r?\\n|$)`), "");
	return out.replace(/^\s*第\s*[零〇一二两三四五六七八九十百千\d]+\s*章[^\n。！？“”]{0,40}(\r?\n|$)/, "").trim();
};

const SPEECH_VERB = /\b(said|says|asked|replied|answered|shouted|yelled|cried|called|whispered|murmured|muttered|barked|snapped|added|continued|exclaimed|screamed|announced|blurted|demanded|cursed|began)\b/i;

// Applied one line at a time, so it can never merge paragraphs
const polishLine = (line) =>
	line
		.replace(/(\d)\s*[—―]\s*(\d)/g, "$1–$2")
		.replace(/\s*(?:—|―|--)+\s*(?=[!?])/g, "") // "Ah——!" -> "Ah!"
		.replace(/\s*(?:—|―|--)+(?=["”’']|$)/g, "...") // interrupted speech
		.replace(/^(["“‘']?)\s*(?:—|―|--)+\s*/, "$1")
		.replace(/([.,!?;:…])\s*(?:—|―|--)+\s*/g, "$1 ")
		.replace(/\s*(?:—|―|--)+\s*/g, ", ")
		// He said: "Hi" -> He said, "Hi"   |   He raised his hand: "Hi" -> He raised his hand. "Hi"
		.replace(/(?<![\]】])[:：]\s*(?=["“])/g, (_m, offset, whole) =>
			SPEECH_VERB.test(whole.slice(0, offset).split(/[.!?]\s/).pop()) ? ", " : ". ")
		.replace(/([.!?,])\s*[~～]+/g, "$1")
		.replace(/[~～]+(?=["”’']|$)/g, ".")
		.trim();

const isAbort = (e, signal) => Boolean(signal?.aborted) || e?.name === "AbortError" || e?.constructor?.name === "APIUserAbortError";

// Errors that will not fix themselves on retry: bad request, bad key, out of credit
const isFatal = (e) => [400, 401, 402].includes(e?.status);

const safeParseJson = (raw) => {
	const match = (raw || "").match(/\{[\s\S]*\}/);
	if (!match) return null;
	try { return JSON.parse(match[0]); } catch { return null; }
};

// --- MODEL CALL ---
const callAI = async (system, user, { model = PRIMARY_MODEL, maxTokens = 8000, reasoning = "none", json = false, signal } = {}) => {
	const payload = {
		model,
		temperature: json ? 0.1 : 0.3,
		max_tokens: maxTokens,
		messages: [
			{ role: "system", content: system },
			{ role: "user", content: user },
		],
		provider: { sort: "throughput" }, // prefer the fastest host
	};
	// Omitting "reasoning" does NOT turn it off; it has to be disabled explicitly.
	// The fallback model keeps its own default.
	if (model === PRIMARY_MODEL) {
		payload.reasoning = reasoning === "none" ? { enabled: false } : { effort: reasoning };
	}
	if (json) payload.response_format = { type: "json_object" };

	const response = await openai.chat.completions.create(payload, { signal });
	const choice = response.choices?.[0];
	if (!choice) throw new Error(`No completion returned: ${response.error?.message || "unknown provider error"}`);
	return { text: (choice.message?.content || "").trim(), finishReason: choice.finish_reason };
};

// Run tasks in parallel. If one fails, cancel the rest so you stop paying for them.
const runPool = async (items, limit, worker, parentSignal) => {
	const controller = new AbortController();
	const onAbort = () => controller.abort();
	if (parentSignal?.aborted) controller.abort();
	parentSignal?.addEventListener("abort", onAbort, { once: true });

	const results = new Array(items.length);
	let next = 0;
	let failure = null;

	const run = async () => {
		while (next < items.length && !controller.signal.aborted) {
			const i = next++;
			try {
				results[i] = await worker(items[i], i, controller.signal);
			} catch (e) {
				failure = failure || e;
				controller.abort();
			}
		}
	};

	try {
		await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
	} finally {
		parentSignal?.removeEventListener("abort", onAbort);
	}
	if (parentSignal?.aborted) throw Object.assign(new Error("Translation aborted"), { name: "AbortError" });
	if (failure) throw failure;
	return results;
};

const groupBySize = (items, maxChars) => {
	const groups = [];
	let size = 0;
	for (const item of items) {
		if (!groups.length || size + item.zh.length > maxChars) {
			groups.push([]);
			size = 0;
		}
		groups[groups.length - 1].push(item);
		size += item.zh.length;
	}
	return groups;
};

// --- HALLUCINATION AND DUPLICATION CHECKS ---
// These only trigger a retry, so an occasional false alarm costs time, never content.
const AI_CHATTER = /^\W*(here('s| is) the (\w+ )?translation|translation( is)? (complete|note)|end of translation|translator['’]?s? note|t\/n\b|as an ai\b|i('m| am) sorry, but i (can|am)|i (cannot|can['’]t) (translate|assist|help with)|please provide (the|more) (text|chinese|original|context))/i;
const ZH_QUOTE = /[“”「」『』"‘’]/;

const lineProblem = (zh, en, sourceUsesQuotes) => {
	const cjkCount = (zh.match(CJK_ALL) || []).length;
	const letters = (zh.match(/[\p{L}\p{N}]/gu) || []).length;
	if (AI_CHATTER.test(en)) return "AI commentary";
	if (en.length > letters * 8 + 80) return "added content";
	if (cjkCount >= 15 && en.length < cjkCount * 1.2) return "missing content";
	// Speech on one side only usually means the lines have shifted
	if (/^[“「『"]/.test(zh) && !/["“”‘「]/.test(en)) return "lost dialogue";
	if (sourceUsesQuotes && /^["“]/.test(en) && !ZH_QUOTE.test(zh)) return "unexpected dialogue";
	return null;
};

const overlap = (a, b) => {
	let shared = 0;
	for (const x of a) if (b.has(x)) shared++;
	return shared / (a.size + b.size - shared || 1);
};
const wordSet = (en) => new Set(en.toLowerCase().match(/[a-z0-9']+/g) || []);
const pairSet = (zh) => {
	const chars = zh.match(CJK_ALL) || [];
	return new Set(chars.slice(1).map((c, i) => chars[i] + c));
};

// Lines whose English is nearly identical although their Chinese is not.
// Repetition that exists in the original is kept.
const findCopies = (lines, translated) => {
	const copies = new Set();
	const seen = [];
	for (const { id, zh } of lines) {
		const words = wordSet(translated.get(id) || "");
		if (words.size < 6) continue;
		const pairs = pairSet(zh);
		for (const other of seen) {
			if (overlap(words, other.words) > 0.85 && overlap(pairs, other.pairs) < 0.5) {
				copies.add(id).add(other.id);
			}
		}
		seen.push({ id, words, pairs });
	}
	return copies;
};

// --- NUMBERED-LINE PROTOCOL ---
const formatLines = (lines) => lines.map((l) => `[${l.id}] ${l.zh}`).join("\n");

const parseNumbered = (text) => {
	const map = new Map();
	let current = null;
	for (const raw of toLines(text)) {
		if (raw.startsWith("```") || (!/^\**\[\d+\]/.test(raw) && AI_CHATTER.test(raw))) continue;
		const m = raw.match(/^\**\[(\d+)\]\**\s*(.*)$/);
		if (m) {
			current = Number(m[1]);
			map.set(current, m[2].trim());
		} else if (current !== null) {
			map.set(current, `${map.get(current)} ${raw}`.trim());
		}
	}
	return map;
};

// --- VOCABULARY ---
const vocabCache = new Map();

const getVocabDocs = async (bookId) => {
	const key = String(bookId); // ObjectId instances never match as Map keys
	if (!vocabCache.has(key)) vocabCache.set(key, await Vocab.find({ book: bookId }));
	return vocabCache.get(key);
};

const glossaryBlock = (vocab, zhText) => {
	const active = vocab.filter((v) => zhText.includes(v.original));
	return active.length ? active.map((v) => `${v.original}=${v.translation}`).join("\n") : "";
};

const extractionInstruction = `You build the glossary for translating a Chinese web novel chapter into English. List names and fixed terms whose English must stay identical everywhere.

INCLUDE: characters, places, organizations, venues, and every name-based form of address (城哥, 小雅, 顧三爺), plus online usernames.
SKIP: ordinary words, common endearments (寶貝 = just "baby" or "darling"), generic product words (席夢思 = just "mattress"), job titles on their own.

HOW TO RENDER
- Personal names of Chinese characters: standard pinyin, surname first (林小雨 = Lin Xiaoyu).
- ONLINE USERNAMES, screen names and descriptive nicknames: translate the MEANING, never pinyin (寶媽 = Baby's Mom, 雪菜 = Snow Veggie, 土豆 = Potato, 夜末黃昏 = Twilight at Night's End). Leave out prefixes such as 匿名.
- Organizations and venues: pinyin or meaning for the name, but always translate the category word (義信堂會 = Yixin Society, 萬象廣場 = Wanxiang Plaza).
- Forms of address: natural English, same style throughout (城哥 = Brother Cheng).
- Phonetic transliterations of foreign names: the real spelling (罗杰 = Roger, not Luo Jie). Judge from the setting and surrounding names.
- Real public figures: their documented English name.
- An alias that is just another spelling of a known person's name gets the same English name (鲨鱼 = Shaq, 奥尼尔 = Shaq).

Copy the Chinese exactly as written in the text. Output only JSON: {"terms":[{"zh":"...","en":"..."}]}. If there are none: {"terms":[]}`;

const extractVocab = async (lines, known, signal, onLog) => {
	const source = lines.map((l) => l.zh).join("\n");
	const knownBlock = glossaryBlock(known, source);
	const seen = new Set(known.map((v) => v.original));
	const found = [];

	// The whole chapter is scanned, not only its opening
	const results = await runPool(groupBySize(lines, 12000), CONCURRENCY, async (group, _i, poolSignal) => {
		try {
			const user = `${knownBlock ? `KNOWN TERMS (do not list again):\n${knownBlock}\n\n` : ""}TEXT:\n${group.map((l) => l.zh).join("\n")}`;
			const { text } = await callAI(extractionInstruction, user, { maxTokens: 4000, json: true, signal: poolSignal });
			const terms = safeParseJson(text)?.terms;
			if (!Array.isArray(terms)) throw new Error("unreadable JSON");
			return terms;
		} catch (e) {
			if (isAbort(e, poolSignal) || isFatal(e)) throw e;
			onLog("warning", `Pre-flight extraction failed for one section: ${e.message}`);
			return [];
		}
	}, signal);

	for (const t of results.flat()) {
		const original = String(t?.zh || "").trim();
		const translation = String(t?.en || "").trim();
		// These get saved to your database, so reject anything suspicious
		const valid = original.length >= 2 && original.length <= 20 && CJK.test(original) && source.includes(original)
			&& translation && translation.length <= 60 && !CJK.test(translation) && !/[\n=]/.test(translation);
		if (valid && !seen.has(original)) {
			seen.add(original);
			found.push({ original, translation, fixed: false });
		}
	}
	return found;
};

// --- PROSE ---
const proseInstruction = `You are a professional literary translator of Chinese web novels (contemporary, urban, suspense, romance, xianxia and more). Write the English a skilled novelist would write while staying faithful.

FORMAT
- Every input line starts with an id like [12]. Output exactly one English line for each id, starting with the same id.
- Never merge, split, skip, reorder or add lines.
- Add nothing that is not in the source: no invented details, explanations or extra dialogue. Leave nothing out.
- Never repeat one line's translation under another id.
- Lines under CONTEXT are for understanding only. Never translate or output them.
- Output nothing else: no notes, no commentary, no markdown.

QUALITY
- Translate meaning, not word order. Render idioms and slang as natural English.
- Dialogue must sound spoken. Keep each character's voice and register.
- Preserve the tone and mood (sweet, cold, eerie, sarcastic, violent, intimate, humorous).
- Keep tense and point of view consistent. Work out dropped subjects and pronouns from context, and follow 他 / 她 for gender.
- Never confuse or swap characters. Keep who speaks and who acts exactly as in the original.
- Translate everything into English, including place names, system messages, UI text and bracketed text. No Chinese or Japanese characters in the output.
- Do not use em dashes. Use commas, periods or ellipses.
- Online handles and nicknames are translated by meaning, never pinyin.
- Translate endearments (小寶貝 = little darling). Render "Name + 哥 / 姐" as "Brother Name" / "Sister Name".


NATURAL ENGLISH
- Chinese web novels overuse 下一刻, 一瞬, 忽然, 竟是, 微微, 淡淡 and exclamation marks. Do not echo each one as "the next moment", "suddenly", "slightly" or "!". Vary them, or drop them where English does not need them. Keep "!" for real shouting or shock.
- Every sentence must be grammatically complete, unless the original is a deliberate fragment.
- Introduce speech with a comma only after a speech verb (He said, "..."). After an action, end the sentence first (He raised his hand. "...").
- Units: in modern settings, convert correctly (1 斤 = 0.5 kg, about 1.1 lb; 1 里 = 0.5 km). In historical, wuxia or xianxia settings, keep the period feel (jin, li, zhang). Never relabel a number with the wrong unit (十斤 is not "ten pounds").
- No tildes (~). Show a playful tone through wording.
- Write chat messages as [Username]: message.

DAMAGED SOURCE
- The source may contain typos, wrong homophones (姓名 written for 性命), or words masked with *. Translate what the author clearly meant, judging from context. Never output a broken sentence or a stray asterisk because of them.`;

const translateChunk = async (chunk, context, vocab, { signal, onLog, label }) => {
	const glossary = glossaryBlock(vocab, chunk.map((l) => l.zh).join("\n"));
	const system = glossary
		? `${proseInstruction}\n\nMANDATORY TERMINOLOGY (use these exact English forms):\n${glossary}`
		: proseInstruction;

	const done = new Map();
	const doubtful = new Map(); // failed a check: used only if no attempt does better
	const usesQuotes = chunk.some((l) => ZH_QUOTE.test(l.zh));
	const models = [PRIMARY_MODEL, PRIMARY_MODEL, FALLBACK_MODEL, FALLBACK_MODEL];
	let lastError = null;

	for (let attempt = 0; attempt < models.length; attempt++) {
		const pending = chunk.filter((l) => !done.has(l.id)); // only redo what is missing or doubtful
		if (!pending.length) break;
		if (attempt === models.length - 1 && pending.every((l) => doubtful.has(l.id))) break;

		// Retried lines are scattered, so show the whole section around them
		const background = attempt === 0 ? context : [...context, ...chunk];
		const user = `${background.length ? `CONTEXT:\n${background.map((l) => l.zh).join("\n")}\n\n` : ""}TRANSLATE:\n${formatLines(pending)}`;
		try {
			const { text, finishReason } = await callAI(system, user, { model: models[attempt], reasoning: PROSE_REASONING, signal });
			const parsed = parseNumbered(text);
			// A cut-off reply leaves its last line incomplete
			if (finishReason === "length") parsed.delete([...parsed.keys()].pop());

			const copies = findCopies(chunk, new Map([...parsed, ...done]));
			for (const { id, zh } of pending) {
				const en = parsed.get(id);
				if (!en) continue;
				if (CJK.test(en) || copies.has(id) || lineProblem(zh, en, usesQuotes)) {
					// Among doubtful versions, prefer one without leftover Chinese
					if (!doubtful.has(id) || !CJK.test(en)) doubtful.set(id, en);
				} else {
					done.set(id, en);
				}
			}
			lastError = null;
		} catch (e) {
			if (isAbort(e, signal) || isFatal(e)) throw e;
			lastError = e;
		}

		const left = chunk.filter((l) => !done.has(l.id)).length;
		if (left && attempt < models.length - 1) {
			onLog("warning", `${label}: ${left} line(s) missing or suspicious${lastError ? ` (${lastError.message})` : ""}. Retrying...`);
		}
	}

	for (const [id, en] of doubtful) if (!done.has(id)) done.set(id, en);

	const missing = chunk.filter((l) => !done.has(l.id));
	if (missing.length) {
		throw new Error(`${label}: ${missing.length} line(s) could not be translated${lastError ? ` (${lastError.message})` : ""}.`);
	}
	return done;
};

// Compares each English line with its Chinese. Corrects "translated" in place.
const reviewChunk = async (chunk, translated, vocab, { signal, onLog, label }) => {
	const result = { ran: false, fixed: [], open: [] };
	const glossary = glossaryBlock(vocab, chunk.map((l) => l.zh).join("\n"));
	const system = `You check an English translation of a Chinese novel against the original, line by line.
Report only SERIOUS errors: wrong meaning, wrong speaker or character, invented content, missing content, text that belongs to another line, or broken English.
Do not report style, word choice or anything merely improvable. The source may contain typos or words masked with *: accept a translation of what was clearly meant.
For each error give a corrected full English line, complete and faithful to that Chinese line only. No em dashes, no Chinese characters.${glossary ? `\nRequired terms:\n${glossary}` : ""}
Output only JSON: {"issues":[{"id":12,"problem":"short reason","fix":"corrected line"}]}. If there are none: {"issues":[]}`;
	const user = chunk.map((l) => `[${l.id}]\nZH: ${l.zh}\nEN: ${translated.get(l.id)}`).join("\n\n");

	try {
		const { text } = await callAI(system, user, { maxTokens: 6000, json: true, signal });
		const issues = safeParseJson(text)?.issues;
		if (!Array.isArray(issues)) throw new Error("no usable JSON output");
		result.ran = true;

		// Flagging half the lines means the reviewer is unreliable, not that they are all wrong
		const trusted = issues.length <= Math.max(3, chunk.length / 2);
		const usesQuotes = chunk.some((l) => ZH_QUOTE.test(l.zh));
		for (const issue of issues) {
			const line = chunk.find((l) => l.id === Number(issue?.id));
			if (!line) continue;
			const fix = typeof issue.fix === "string" ? issue.fix.replace(/^\[\d+\]\s*/, "").replace(/\s*\n\s*/g, " ").trim() : "";
			if (fix === translated.get(line.id)) continue;
			const entry = { id: line.id, problem: String(issue.problem || "error").slice(0, 80) };
			const usable = trusted && fix && !CJK.test(fix) && !lineProblem(line.zh, fix, usesQuotes)
				&& !findCopies(chunk, new Map(translated).set(line.id, fix)).has(line.id);
			if (usable) translated.set(line.id, fix);
			(usable ? result.fixed : result.open).push(entry);
		}
	} catch (e) {
		if (isAbort(e, signal)) throw e;
		onLog("warning", `${label}: review skipped: ${e.message}`);
	}
	return result;
};

const translateTitle = async (title, vocab, signal, onLog) => {
	if (!CJK.test(title || "")) return { title: (title || "").trim(), failed: false };
	const glossary = glossaryBlock(vocab, title);
	const system = `Translate a Chinese web novel chapter title into English.${glossary ? `\nUse these terms:\n${glossary}` : ""}
Output only the title: no "Chapter", no numbers, no explanations. Keep very short or symbolic titles short and literal. Never refuse.`;

	for (const model of [PRIMARY_MODEL, PRIMARY_MODEL, FALLBACK_MODEL]) {
		try {
			const { text } = await callAI(system, `Title:\n${title}`, { model, maxTokens: 800, signal });
			const out = polishLine(text.replace(/^["“]|["”]$/g, "").replace(/^chapter\s*\d+\s*[:.\-]?\s*/i, ""));
			if (out && out.length <= 120 && !out.includes("\n") && !CJK.test(out)) return { title: out, failed: false };
			onLog("warning", `Unusable title output: ${out.slice(0, 80)}`);
		} catch (e) {
			if (isAbort(e, signal) || isFatal(e)) throw e;
			onLog("warning", `Title translation failed: ${e.message}`);
		}
	}
	return { title: "Untitled", failed: true };
};

// --- GLOSSARY CHECK AND REPAIR ---
const hasTerm = (english, term) => {
	const body = escapeRegex(term).replace(/\s+/g, "[\\s\\-]+");
	return new RegExp(`(?<![A-Za-z0-9])${body}(?:s|['’]s)?(?![A-Za-z0-9])`, "i").test(english);
};

// Returns Map(lineId -> [vocab entries that are missing from that line])
const findMissed = (lines, translated, vocab) => {
	const sorted = [...vocab].filter((v) => v.original.length >= 2).sort((a, b) => b.original.length - a.original.length);
	const missed = new Map();
	for (const { id, zh } of lines) {
		let remaining = zh;
		for (const v of sorted) {
			if (!remaining.includes(v.original)) continue;
			remaining = remaining.split(v.original).join(" "); // a longer term covers the shorter ones inside it
			if (hasTerm(translated.get(id), v.translation)) continue;
			if (!missed.has(id)) missed.set(id, []);
			missed.get(id).push(v);
		}
	}
	return missed;
};

const repairLines = async (lines, translated, missed, signal, onLog) => {
	const targets = lines.filter((l) => missed.has(l.id));
	const system = `You fix terminology in a translated novel. Each item has an id, the Chinese line, the current English and the required English terms.
Edit each English line as little as possible so it uses the required terms naturally. Output one line per item in the form [id] corrected English. No other text.`;

	try {
		await runPool(groupBySize(targets, CHUNK_CHARS), CONCURRENCY, async (group, _i, poolSignal) => {
			const user = group.map((l) =>
				`[${l.id}]\nChinese: ${l.zh}\nEnglish: ${translated.get(l.id)}\nRequired: ${missed.get(l.id).map((v) => `${v.original}=${v.translation}`).join("; ")}`
			).join("\n\n");
			const { text } = await callAI(system, user, { signal: poolSignal });
			const parsed = parseNumbered(text);
			for (const { id } of group) {
				const fixed = parsed.get(id);
				const before = translated.get(id);
				// Reject anything that is clearly not a light edit of the same line
				if (fixed && !CJK.test(fixed) && fixed.length > before.length * 0.6 && fixed.length < before.length * 1.6 + 30) {
					translated.set(id, polishLine(fixed));
				}
			}
		}, signal);
	} catch (e) {
		if (isAbort(e, signal)) throw e;
		onLog("warning", `Glossary repair skipped: ${e.message}`);
	}
};

// --- MAIN ---
const translateChapter = async (chineseTitle, chineseContent, bookId, bookTitle, onLog = () => { }, abortSignal) => {
	try {
		onLog("info", "Sanitizing source text...");
		const source = removeAuthorNotes(sanitizeChineseText(normalizeChapterInput(chineseTitle, chineseContent)));
		const lines = tidySceneBreaks(rejoinSplitParagraphs(toLines(source))).map((zh, i) => ({ id: i + 1, zh }));
		if (!lines.length) throw new Error("Chapter is empty after cleanup.");

		const vocabDocs = await getVocabDocs(bookId);

		onLog("info", "Pre-flight: Scanning for new terminology...");
		const newVocab = await extractVocab(lines, vocabDocs, abortSignal, onLog);
		onLog("info", `Pre-flight found ${newVocab.length} new terms.`);
		const vocab = [...vocabDocs, ...newVocab];

		// Lines with no words (e.g. "***", "……") pass through untouched
		const translatable = lines.filter((l) => /[\p{L}\p{N}]/u.test(l.zh));
		const chunks = groupBySize(translatable, CHUNK_CHARS);
		onLog("info", `Translating title and ${chunks.length} chunk(s) in parallel...`);

		// Title and chunks share one pool, so a failure or abort cancels them all
		const jobs = [{ title: true }, ...chunks.map((chunk, i) => ({ chunk, i }))];
		const [titleResult, ...chunkResults] = await runPool(jobs, CONCURRENCY, async (job, _n, signal) => {
			if (job.title) return translateTitle(chineseTitle, vocab, signal, onLog);
			const start = translatable.indexOf(job.chunk[0]);
			const context = translatable.slice(Math.max(0, start - CONTEXT_LINES), start);
			const result = await translateChunk(job.chunk, context, vocab, { signal, onLog, label: `Chunk ${job.i + 1}/${chunks.length}` });
			const review = REVIEW
				? await reviewChunk(job.chunk, result, vocab, { signal, onLog, label: `Chunk ${job.i + 1}/${chunks.length}` })
				: null;
			onLog("info", `Chunk ${job.i + 1}/${chunks.length} done.`);
			return { result, review };
		}, abortSignal);

		const translated = new Map(lines.map((l) => [l.id, l.zh.replace(/……/g, "...")]));
		for (const { result } of chunkResults) for (const [id, en] of result) translated.set(id, polishLine(en));

		// Replace any leaked Chinese terms (longest first). Existing English is left alone.
		const cleanedTitle = titleResult.title;
		const byLength = [...vocab].filter((v) => v.original.length >= 2).sort((a, b) => b.original.length - a.original.length);
		for (const [id, en] of translated) {
			if (!CJK.test(en)) continue;
			let out = en;
			for (const v of byLength) out = out.split(v.original).join(` ${v.translation} `);
			translated.set(id, out.replace(/ {2,}/g, " ").trim());
		}

		let missed = findMissed(translatable, translated, vocab);
		if (missed.size) {
			onLog("info", `Correcting glossary terms in ${missed.size} line(s)...`);
			await repairLines(translatable, translated, missed, abortSignal, onLog);
			missed = findMissed(translatable, translated, vocab);
		}

		const translatedContent = lines.map((l) => translated.get(l.id)).join("\n\n");

		// --- QUALITY SCORE ---
		let qualityScore = 100;
		const scoreReasons = [];
		const penalize = (penalty, reason) => {
			qualityScore -= penalty;
			scoreReasons.push(reason(penalty));
		};

		if (titleResult.failed) penalize(15, (p) => `Title Penalty (-${p}): The chapter title failed to translate.`);

		const leftovers = (translatedContent.match(CJK_ALL) || []).length;
		if (leftovers) penalize(leftovers * 2, (p) => `Translation Penalty (-${p}): Found ${leftovers} untranslated Asian characters.`);

		const byTerm = new Map();
		for (const [id, terms] of missed) {
			for (const v of terms) {
				if (!byTerm.has(v.original)) byTerm.set(v.original, { term: v.translation, original: v.original, paragraphs: [] });
				byTerm.get(v.original).paragraphs.push(id);
			}
		}
		const missedTermsData = [...byTerm.values()];
		if (missedTermsData.length) {
			const list = missedTermsData.map((m) => `"${m.term}" (Para ${m.paragraphs.join(", ")})`).join(", ");
			penalize(Math.min(missedTermsData.length * 3, 15), (p) => `Glossary Penalty (-${p}): Missed ${missedTermsData.length} term(s) → ${list}.`);
		}

		// Lines that still fail a check after every retry: worth reading before you publish
		const usesQuotes = translatable.some((l) => ZH_QUOTE.test(l.zh));
		const copies = findCopies(translatable, translated);
		const suspects = translatable
			.map((l) => ({ id: l.id, problem: copies.has(l.id) ? "possible duplicate" : lineProblem(l.zh, translated.get(l.id), usesQuotes) }))
			.filter((x) => x.problem);
		const describe = (list) => list.map((x) => `Para ${x.id}: ${x.problem}`).join("; ");
		if (suspects.length) {
			penalize(Math.min(suspects.length * 3, 15), (p) => `Suspicious Lines (-${p}): please read ${describe(suspects)}.`);
		}

		if (REVIEW) {
			const reviews = chunkResults.map((c) => c.review);
			const open = reviews.flatMap((x) => x.open);
			const fixed = reviews.flatMap((x) => x.fixed);
			const skipped = reviews.filter((x) => !x.ran).length;
			if (open.length) penalize(Math.min(open.length * 2, 16), (p) => `Accuracy Penalty (-${p}): unresolved ${describe(open)}.`);
			if (fixed.length) scoreReasons.push(`Accuracy Review: corrected ${fixed.length} line(s): ${describe(fixed)}.`);
			if (skipped) scoreReasons.push(`Accuracy Review: could not check ${skipped} of ${reviews.length} chunk(s).`);
			else if (!open.length && !fixed.length) scoreReasons.push("Accuracy Review: Passed (no serious errors).");
		}

		return {
			translatedTitle: cleanedTitle,
			translatedContent,
			newVocabItems: newVocab,
			qualityScore: Math.max(0, Math.min(100, Math.round(qualityScore))),
			scoreReasons,
			missedTermsData,
		};
	} catch (error) {
		onLog("error", `Agent Error: ${error.message}`);
		throw error;
	}
};

const clearVocabCache = (bookId) => {
	vocabCache.delete(String(bookId));
};

// Kept so existing imports still work
const resetModelQuotaState = () => { };

module.exports = { translateChapter, clearVocabCache, resetModelQuotaState };