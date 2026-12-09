export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  const apiKey = process.env.GEMINI_API_KEY;

  if (req.method === 'GET') {
    return res.status(200).json({
      status: 'ok',
      service: 'Mutqin AI Engine v4.0',
      hasApiKey: Boolean(apiKey),
      timestamp: new Date().toISOString()
    });
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
    const {
      topic = '',
      mode = 'exam',
      lang = 'ar',
      difficulty = 'medium',
      count = 5,
      isPro = false,
      sourceUrl = '',
      focusArea = 'balanced',
      tutorStyle = 'detailed',
      imageData = null, // { mimeType, base64 }
      pdfData = null,   // { mimeType, base64, name }
      audioData = null, // { mimeType, base64 }
      customAdminKey = ''
    } = body;

    const serverAdminCode = process.env.ADMIN_SECRET_CODE || 'MUTQIN2026';
    if (mode === 'verify_admin') {
      const valid = String(customAdminKey || '').trim() === String(serverAdminCode).trim();
      return res.status(200).json({ valid });
    }

    const detectedUrl = extractFirstUrl(sourceUrl || topic);
    let extractedContext = '';
    if (detectedUrl) {
      extractedContext = await scrapeEducationalContent(detectedUrl);
    }

    const cleanRawTopic =
      cleanKeyboardNoise(topic.replace(detectedUrl || '', '').trim()) ||
      (pdfData?.name ? cleanKeyboardNoise(pdfData.name.replace(/\.pdf$/i, '')) : '') ||
      (extractedContext ? extractTopicHint(extractedContext, lang) : (lang === 'ar' ? 'مراجعة دراسية شاملة' : 'Comprehensive Study Review'));

    if (!apiKey) {
      return res.status(200).json({
        fallback: true,
        warning: lang === 'ar'
          ? 'مفتاح GEMINI_API_KEY غير مضبوط على Vercel — تم تفعيل المحرك التعليمي المخصص.'
          : 'GEMINI_API_KEY is missing on Vercel — local tailored study engine active.',
        data: buildSmartFallback({ topic: cleanRawTopic, mode, lang, count, isPro, focusArea })
      });
    }

    const targetLines = isPro ? 20 : 10;
    const seed = Math.floor(Math.random() * 999999);
    const promptText = buildPrompt({
      topic: cleanRawTopic,
      mode,
      lang,
      difficulty,
      count: Math.min(Math.max(Number(count) || 5, 3), 12),
      isPro,
      targetLines,
      focusArea,
      tutorStyle,
      extractedContext,
      seed
    });

    const parts = [{ text: promptText }];
    if (imageData?.base64 && imageData?.mimeType) {
      parts.push({ inlineData: { mimeType: imageData.mimeType, data: imageData.base64 } });
    }
    if (pdfData?.base64 && pdfData?.mimeType) {
      parts.push({ inlineData: { mimeType: pdfData.mimeType, data: pdfData.base64 } });
    }
    if (audioData?.base64 && audioData?.mimeType) {
      parts.push({ inlineData: { mimeType: audioData.mimeType, data: audioData.base64 } });
    }

    const models = [
      'gemini-2.5-flash',
      'gemini-2.5-flash-lite',
      'gemini-2.0-flash',
      'gemini-1.5-flash'
    ];

    let lastError = '';
    for (const model of models) {
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 18000);

        const response = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: controller.signal,
            body: JSON.stringify({
              contents: [{ parts }],
              generationConfig: {
                temperature: 0.85,
                topP: 0.95,
                maxOutputTokens: isPro ? 4096 : 2600,
                responseMimeType: 'application/json'
              }
            })
          }
        );

        clearTimeout(timeout);

        if (!response.ok) {
          const errText = await response.text();
          lastError = `${model} (${response.status}): ${errText.slice(0, 120)}`;
          continue;
        }

        const result = await response.json();
        const rawText = result?.candidates?.[0]?.content?.parts?.[0]?.text || '';
        const parsed = safeParseJson(rawText);

        if (parsed && validatePayload(parsed, mode)) {
          parsed.cleanTitle = summarizeTitle(parsed.cleanTitle || cleanRawTopic, lang);
          parsed.modelUsed = model;
          return res.status(200).json({
            fallback: false,
            modelUsed: model,
            data: parsed
          });
        }
      } catch (err) {
        lastError = `${model}: ${err.message}`;
      }
    }

    return res.status(200).json({
      fallback: true,
      warning: lang === 'ar'
        ? `ضغط مؤقت على خوادم الذكاء الاصطناعي — تم توليد محتوى مخصص لموضوع "${summarizeTitle(cleanRawTopic, lang)}".`
        : `Temporary AI load — generated tailored content for "${summarizeTitle(cleanRawTopic, lang)}".`,
      debugError: lastError,
      data: buildSmartFallback({ topic: cleanRawTopic, mode, lang, count, isPro, focusArea })
    });
  } catch (err) {
    return res.status(200).json({
      fallback: true,
      warning: 'تم تفعيل المحرك الاحتياطي الذكي.',
      data: buildSmartFallback({ topic: 'رياضيات توجيهي الأردن', mode: 'exam', lang: 'ar', count: 5, isPro: false, focusArea: 'balanced' })
    });
  }
}

function extractFirstUrl(text) {
  if (!text) return '';
  const match = text.match(/https?:\/\/[^\s"'<>]+/i);
  return match ? match[0] : '';
}

function cleanKeyboardNoise(str) {
  if (!str) return '';
  return str
    .replace(/\b[A-Za-z;,\[\]\/\\']{6,}\b/g, (token) => (/^[A-Za-z]+$/.test(token) ? token : ''))
    .replace(/\s+/g, ' ')
    .trim();
}

function summarizeTitle(raw, lang) {
  const cleaned = cleanKeyboardNoise(raw)
    .replace(/(شرح|اسئلة|أسئلة|فقرات|وحل|وابصر شو|كامل|مفصل|لوسمحت|أريد|اريد|اعطني)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return lang === 'ar' ? 'مراجعة دراسية مركزة' : 'Focused Study Review';
  return cleaned.split(' ').slice(0, 6).join(' ');
}

function extractTopicHint(text, lang) {
  const lines = text.split('\n').map(l => l.trim()).filter(l => l.length > 8);
  return lines[0] ? lines[0].slice(0, 60) : (lang === 'ar' ? 'محتوى الرابط التعليمي' : 'Linked Educational Content');
}

async function scrapeEducationalContent(url) {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 7000);
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MutqinEduBot/3.0)' }
    });
    clearTimeout(timer);
    if (!res.ok) return '';
    const html = await res.text();
    const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const descMatch = html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i);
    const bodyText = html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 3500);
    return `Title: ${titleMatch ? titleMatch[1].trim() : ''}\nDescription: ${descMatch ? descMatch[1].trim() : ''}\nContent: ${bodyText}`;
  } catch {
    return '';
  }
}

function buildPrompt({ topic, mode, lang, difficulty, count, isPro, targetLines, focusArea, tutorStyle, extractedContext, seed }) {
  const isAr = lang === 'ar';
  const languageRule = isAr
    ? 'اكتب الشروحات والأسئلة باللغة العربية الواضحة (مع الحفاظ على الجمل أو المصطلحات الإنجليزية عندما يكون الموضوع لغة إنجليزية).'
    : 'Write ALL explanations, titles, questions, and options strictly in clear English.';

  const mathRule = 'Strict Math/Science Rule: Use ONLY x and y as variables in equations, functions, derivatives, integrals, and physics formulas. Never use Arabic س or ص as math variables.';

  const linkRule = extractedContext
    ? `Extracted link content:\n"""${extractedContext}"""\nIgnore course marketing, teacher names, lesson counts, or platform promo. Focus 100% on academic substance.`
    : '';

  if (mode === 'tutor') {
    return `
You are "Mutqin AI", a comprehensive academic tutor.
Seed: ${seed}
Topic: "${topic}"
Difficulty: ${difficulty}
Focus Area: ${focusArea}
Tutor Style: ${tutorStyle}
${languageRule}
${mathRule}
${linkRule}

Return ONLY valid JSON:
{
  "cleanTitle": "Short main topic title (2-5 words)",
  "summary": "Clear introductory overview",
  "sections": [
    {
      "heading": "Section heading",
      "points": ["Detailed explanation line with example"]
    }
  ],
  "workedExample": {
    "problem": "Worked example using x and y if math/science",
    "steps": ["Step 1", "Step 2", "Step 3"],
    "finalAnswer": "Final answer"
  },
  "examTip": "Practical exam tip"
}

CRITICAL: Total explanation lines across "sections" MUST be ${targetLines} (${isPro ? '20 lines for VIP PRO' : '10 lines for FREE'}).
`;
  }

  if (mode === 'error_hunt') {
    return `
You are "Mutqin AI", generating a "Spot the Error" diagnostic challenge.
Seed: ${seed}
Topic: "${topic}"
Difficulty: ${difficulty}
Focus Area: ${focusArea}
Count: ${count}
${languageRule}
${mathRule}
${linkRule}

Each item MUST contain a specific "statement" with ONE error, and options MUST pinpoint WHICH part/word/number/sign inside that statement is wrong.
Example: statement = "I used to went to my school." -> options pinpoint the exact wrong word ("went" -> should be "go").
Randomize correctIndex (0..3).

Return ONLY valid JSON:
{
  "cleanTitle": "Short topic title (2-5 words)",
  "questions": [
    {
      "statement": "Statement/equation/sentence with a single error",
      "question": "Pinpoint the exact error location in the statement:",
      "options": ["Option 1", "Option 2", "Option 3", "Option 4"],
      "correctIndex": 2,
      "correction": "Full corrected statement",
      "explanation": "Why this part is wrong and how to fix it"
    }
  ]
}
`;
  }

  return `
You are "Mutqin AI", an exam generator.
Seed: ${seed}
Topic: "${topic}"
Difficulty: ${difficulty}
Focus Area: ${focusArea}
Count: ${count}
${languageRule}
${mathRule}
${linkRule}

Randomize correctIndex (0..3) across questions.
Return ONLY valid JSON:
{
  "cleanTitle": "Short topic title (2-5 words)",
  "questions": [
    {
      "question": "Academic question text",
      "options": ["Option A", "Option B", "Option C", "Option D"],
      "correctIndex": 1,
      "explanation": "Step-by-step explanation"
    }
  ]
}
`;
}

function safeParseJson(text) {
  try {
    const cleaned = text.replace(/```json/gi, '').replace(/```/g, '').trim();
    return JSON.parse(cleaned);
  } catch {
    const s = text.indexOf('{');
    const e = text.lastIndexOf('}');
    if (s !== -1 && e !== -1 && e > s) {
      try { return JSON.parse(text.slice(s, e + 1)); } catch { return null; }
    }
    return null;
  }
}

function validatePayload(data, mode) {
  if (!data || typeof data !== 'object') return false;
  if (mode === 'tutor') return Array.isArray(data.sections) && data.sections.length > 0;
  return Array.isArray(data.questions) && data.questions.length > 0;
}

function buildSmartFallback({ topic, mode, lang, count = 5, isPro = false, focusArea = 'balanced' }) {
  const isEn = lang === 'en';
  const cleanTitle = summarizeTitle(topic, lang);
  const lower = (topic || '').toLowerCase();
  const isEnglishSubject = isEn || /english|انجليزي|إنجليزي|used to|tense|grammar/.test(lower);
  const n = Math.min(Math.max(Number(count) || 5, 3), 10);

  if (mode === 'tutor') {
    const targetLines = isPro ? 20 : 10;
    const base = isEnglishSubject
      ? [
          `In "${cleanTitle}", identify the verb structure and time clue before choosing the tense.`,
          `Use "used to + base verb" for past habits that no longer happen now.`,
          `In Type 2 conditionals, pair Past Simple with (would + base verb).`,
          `Check subject-verb agreement carefully when prepositional phrases separate subject and verb.`,
          `In passive voice, focus on the action and use (be + past participle).`,
          `Verify irregular past participles instead of guessing -ed endings.`,
          `Use equations with variables x and y clearly when modeling quantitative problems (${focusArea}).`,
          `Check negative and question forms so auxiliary verbs stay in base form.`,
          `Review context clues in surrounding sentences to confirm meaning.`,
          `Summarize each rule in your own words to lock it into memory.`
        ]
      : [
          `في موضوع "${cleanTitle}" نبدأ بفهم القاعدة الأساسية وتحديد المتغيرين x و y بوضوح (${focusArea}).`,
          `نرتب خطوات الحل خطوة بخطوة لتفادي أخطاء الإشارات عند نقل الحدود بين الطرفين.`,
          `في المعادلة الخطية ax + b = c نطرح b أولاً ثم نقسم على معامل x.`,
          `في الاقترانات y = f(x) نحدد مجال x ومدى y بدقة قبل الرسم أو التعويض.`,
          `مشتقة x^n هي n·x^(n-1) ومشتقة الثابت تساوي صفراً.`,
          `في التكامل غير المحدود نضيف ثابت التكامل C دائماً بعد إيجاد التابع الأصلي.`,
          `نختبر صحة قيمة x بالتعويض المباشر في المسألة الأصلية.`,
          `ننتبه لوحدات القياس في المسائل الفيزيائية والحسابية قبل استخراج الناتج.`,
          `نلخص الأفكار الوزارية المتكررة ونحل تمارين متنوعة حولها.`,
          `المراجعة المنظمة للخطوات تمنحك الدرجة الكاملة حتى لو أخطأت في حساب أخير.`
        ];

    const points = [];
    for (let i = 0; i < targetLines; i++) {
      points.push(base[i % base.length] + (i >= base.length ? ` (${i + 1})` : ''));
    }

    return {
      cleanTitle,
      summary: isEn
        ? `Structured study guide for "${cleanTitle}" with clear steps and examples.`
        : `شرح منظم وشامل لموضوع "${cleanTitle}" مع خطوات تطبيقية وأمثلة واضحة.`,
      sections: [
        { heading: isEn ? 'Core Concepts & Rules' : 'المحور الأول: المفاهيم والقواعد الأساسية', points: points.slice(0, Math.ceil(points.length / 2)) },
        { heading: isEn ? 'Applications & Problem Solving' : 'المحور الثاني: التطبيقات وحل المسائل', points: points.slice(Math.ceil(points.length / 2)) }
      ],
      workedExample: {
        problem: isEn ? 'Solve for x: 3x + 6 = 21' : 'أوجد قيمة x في المعادلة: 3x + 6 = 21',
        steps: isEn ? ['Subtract 6 from both sides: 3x = 15', 'Divide by 3: x = 5'] : ['نطرح 6 من الطرفين: 3x = 15', 'نقسم على 3: x = 5'],
        finalAnswer: 'x = 5'
      },
      examTip: isEn ? 'Read every question carefully and verify units/signs.' : 'اقرأ السؤال بدقة وتأكد من الإشارات والوحدات قبل اعتماد الحل.'
    };
  }

  if (mode === 'error_hunt') {
    const bank = isEnglishSubject
      ? [
          {
            statement: 'I used to went to my school every day.',
            question: isEn ? 'Which part contains the error?' : 'أي جزء في الجملة يحتوي على الخطأ؟',
            options: ['I', 'used to', 'went (should be go)', 'my school'],
            correctIndex: 2,
            correction: 'I used to go to my school every day.',
            explanation: isEn ? '"used to" is followed by the base verb "go", not "went".' : 'بعد "used to" يأتي الفعل مجرداً "go" وليس "went".'
          },
          {
            statement: 'She have two brothers in Amman.',
            question: isEn ? 'Which part contains the error?' : 'أي جزء في الجملة يحتوي على الخطأ؟',
            options: ['She', 'have (should be has)', 'two brothers', 'in Amman'],
            correctIndex: 1,
            correction: 'She has two brothers in Amman.',
            explanation: isEn ? 'Singular subject "She" takes "has".' : 'الفاعل المفرد "She" يأخذ "has" وليس "have".'
          }
        ]
      : [
          {
            statement: '2x + 4 = 14   ==>   2x = 18   ==>   x = 9',
            question: 'حدد موضع الخطأ في الخطوات السابقة:',
            options: ['الحد 2x', 'العدد 18 (الصواب 10)', 'المتغير x', 'إشارة المساواة'],
            correctIndex: 1,
            correction: '2x + 4 = 14   ==>   2x = 10   ==>   x = 5',
            explanation: 'نطرح 4 من 14 فينتج 10 وليس 18.'
          },
          {
            statement: 'y = 5x^2   ==>   dy/dx = 5x',
            question: 'حدد موضع الخطأ في الاشتقاق السابق:',
            options: ['المتغير y', 'المشتقة 5x (الصواب 10x)', 'الأس 2', 'الرمز dx'],
            correctIndex: 1,
            correction: 'y = 5x^2   ==>   dy/dx = 10x',
            explanation: 'نضرب الأس 2 في المعامل 5 فينتج 10x.'
          }
        ];

    const questions = [];
    for (let i = 0; i < n; i++) questions.push(bank[i % bank.length]);
    return { cleanTitle, questions };
  }

  const examBank = isEnglishSubject
    ? [
        {
          question: `(${cleanTitle}) Choose the correct form: Ali _____ to play basketball every week.`,
          options: ['use', 'used', 'using', 'uses'],
          correctIndex: 1,
          explanation: 'Past habit uses "used to + base verb".'
        },
        {
          question: `If x + 4 = 10, what is the value of x?`,
          options: ['4', '6', '14', '2'],
          correctIndex: 1,
          explanation: 'x = 10 - 4 = 6.'
        }
      ]
    : [
        {
          question: `في (${cleanTitle}): إذا كانت y = 2x + 5 و x = 4، فما قيمة y؟`,
          options: ['11', '13', '9', '15'],
          correctIndex: 1,
          explanation: 'بالتعويض: y = 2(4) + 5 = 8 + 5 = 13.'
        },
        {
          question: `أوجد قيمة x في المعادلة: 6x = 24`,
          options: ['x = 3', 'x = 4', 'x = 6', 'x = 18'],
          correctIndex: 1,
          explanation: 'بقسمة الطرفين على 6 نجد أن x = 4.'
        }
      ];

  const questions = [];
  for (let i = 0; i < n; i++) questions.push(examBank[i % examBank.length]);
  return { cleanTitle, questions };
}
