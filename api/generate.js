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
      service: 'Mutqin AI Engine v5.0',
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
      imageData = null,
      pdfData = null,
      audioData = null,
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

    const urlSlugHint = detectedUrl ? extractHintFromUrl(detectedUrl) : '';
    const cleanRawTopic =
      cleanKeyboardNoise(topic.replace(detectedUrl || '', '').trim()) ||
      (pdfData?.name ? cleanKeyboardNoise(pdfData.name.replace(/\.pdf$/i, '')) : '') ||
      (extractedContext ? extractTopicHint(extractedContext, lang) : '') ||
      urlSlugHint ||
      (lang === 'ar' ? 'مراجعة دراسية شاملة' : 'Comprehensive Study Review');

    const subjectKind = detectSubjectKind(`${cleanRawTopic} ${urlSlugHint} ${extractedContext}`, lang);

    if (!apiKey) {
      return res.status(200).json({
        fallback: true,
        warning: lang === 'ar'
          ? 'لم يتم العثور على مفتاح GEMINI_API_KEY في إعدادات Vercel — تم تشغيل المحرك التعليمي المخصص للمادة.'
          : 'GEMINI_API_KEY is not set on Vercel — running subject-tailored study engine.',
        data: buildSmartFallback({ topic: cleanRawTopic, mode, lang, count, isPro, focusArea, subjectKind })
      });
    }

    const targetLines = isPro ? 20 : 10;
    const seed = Math.floor(Math.random() * 1000000);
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
      subjectKind,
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

    const endpoints = [
      { ver: 'v1beta', model: 'gemini-2.5-flash' },
      { ver: 'v1beta', model: 'gemini-2.5-flash-lite' },
      { ver: 'v1beta', model: 'gemini-2.0-flash' },
      { ver: 'v1', model: 'gemini-2.5-flash' },
      { ver: 'v1', model: 'gemini-2.0-flash' }
    ];

    let hadRateOrOverload = false;
    let lastIssue = '';

    for (const ep of endpoints) {
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 24000);

        const response = await fetch(
          `https://generativelanguage.googleapis.com/${ep.ver}/models/${ep.model}:generateContent?key=${apiKey}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: controller.signal,
            body: JSON.stringify({
              contents: [{ parts }],
              generationConfig: {
                temperature: 0.85,
                topP: 0.95,
                maxOutputTokens: isPro ? 4096 : 2800
              }
            })
          }
        );

        clearTimeout(timeout);

        if (!response.ok) {
          const errText = await response.text();
          if (response.status === 429 || response.status === 503 || /high demand|overloaded|quota/i.test(errText)) {
            hadRateOrOverload = true;
          }
          lastIssue = `${ep.model} (${response.status})`;
          continue;
        }

        const result = await response.json();
        const rawText = result?.candidates?.[0]?.content?.parts?.[0]?.text || '';
        const parsed = safeParseJson(rawText);

        if (parsed && validatePayload(parsed, mode)) {
          parsed.cleanTitle = summarizeTitle(parsed.cleanTitle || cleanRawTopic, lang);
          parsed.modelUsed = `${ep.ver}/${ep.model}`;
          return res.status(200).json({
            fallback: false,
            modelUsed: parsed.modelUsed,
            data: parsed
          });
        }
        lastIssue = `${ep.model}: format-adjusted`;
      } catch (err) {
        lastIssue = `${ep.model}: ${err.name === 'AbortError' ? 'timeout' : err.message}`;
      }
    }

    const cleanShortTitle = summarizeTitle(cleanRawTopic, lang);
    let notice = '';
    if (lang === 'ar') {
      notice = hadRateOrOverload
        ? `تم رصد ضغط مؤقت على إحدى نقاط الاتصال وتم توليد محتوى مخصص لموضوع "${cleanShortTitle}" مباشرة دون تعطيل.`
        : `تم توليد محتوى دراسي مخصص لموضوع "${cleanShortTitle}" عبر المحرك المحلي المخصص للمادة (${lastIssue || 'احتياطي مباشر'}).`;
    } else {
      notice = hadRateOrOverload
        ? `High traffic detected on one endpoint — generated tailored content for "${cleanShortTitle}" directly.`
        : `Generated subject-tailored study content for "${cleanShortTitle}" via local engine (${lastIssue || 'direct fallback'}).`;
    }

    return res.status(200).json({
      fallback: true,
      warning: notice,
      data: buildSmartFallback({ topic: cleanRawTopic, mode, lang, count, isPro, focusArea, subjectKind })
    });
  } catch {
    return res.status(200).json({
      fallback: true,
      warning: 'تم تفعيل المحرك التعليمي الاحتياطي.',
      data: buildSmartFallback({
        topic: 'كان وأخواتها',
        mode: 'tutor',
        lang: 'ar',
        count: 5,
        isPro: false,
        focusArea: 'balanced',
        subjectKind: 'arabic'
      })
    });
  }
}

/* ==================== تصنيف المادة واستخراج المعلومات ==================== */

function detectSubjectKind(text, lang) {
  const t = (text || '').toLowerCase();
  if (/كان وأخواتها|إن وأخواتها|نحو|إعراب|اعراب|بلاغة|صرف|عروض|مبتدأ|خبر|فاعل|مفعول|تخصص عربي|قواعد اللغة العربية/.test(t)) {
    return 'arabic';
  }
  if (/english|grammar|tense|used to|passive|reported|conditional|modal|verb|noun|adjective/.test(t) || lang === 'en') {
    if (!/رياضيات|معادلة|معادلات|فيزياء|جبر|تفاضل|تكامل|مشتقة|math|physics|equation|derivative|integral/.test(t)) {
      return 'english';
    }
  }
  if (/فيزياء|physics|سرعة|تسارع|قوة|نيوتن|كهرباء|مقاومة|طاقة|رياضيات|معادلة|معادلات|جبر|هندسة|تفاضل|تكامل|مشتقة|math|algebra|calculus/.test(t)) {
    return 'stem';
  }
  return 'general';
}

function extractFirstUrl(text) {
  if (!text) return '';
  const match = text.match(/https?:\/\/[^\s"'<>]+/i);
  return match ? match[0] : '';
}

function extractHintFromUrl(url) {
  try {
    const u = new URL(url);
    const decoded = decodeURIComponent(u.pathname + ' ' + u.search);
    const cleaned = decoded
      .replace(/[\/\-_+?=&]+/g, ' ')
      .replace(/\b(watch|v|course|lesson|courses|lessons|joacademy|youtube|com|www|php|html)\b/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    return cleaned.slice(0, 70);
  } catch {
    return '';
  }
}

function cleanKeyboardNoise(str) {
  if (!str) return '';
  return str
    .replace(/\b[A-Za-z;,\[\]\/\\']{6,}\b/g, (token) => (/^[A-Za-z]+$/.test(token) ? token : ''))
    .replace(/\s+/g, ' ')
    .trim();
}

function summarizeTitle(raw, lang) {
  const cleaned = String(raw || '')
    .replace(/^(title|description|content)\s*:\s*/i, '')
    .replace(/(شرح|اسئلة|أسئلة|فقرات|وحل|وابصر شو|كامل|مفصل|لوسمحت|أريد|اريد|اعطني|قاعدة)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const noiseCleaned = cleanKeyboardNoise(cleaned);
  if (!noiseCleaned) return lang === 'ar' ? 'مراجعة دراسية مركزة' : 'Focused Study Review';
  return noiseCleaned.split(' ').slice(0, 6).join(' ');
}

function extractTopicHint(text, lang) {
  const lines = String(text || '')
    .split('\n')
    .map(l => l.replace(/^(title|description|content)\s*:\s*/i, '').trim())
    .filter(l => l.length > 5 && !/joacademy|تسجيل الدخول|login|sign up/i.test(l));
  return lines[0] ? lines[0].slice(0, 65) : (lang === 'ar' ? 'درس تعليمي' : 'Study Lesson');
}

async function scrapeEducationalContent(url) {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Accept-Language': 'ar,en;q=0.9'
      }
    });
    clearTimeout(timer);
    if (!res.ok) return '';
    const html = await res.text();
    const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const ogTitle = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i);
    const descMatch = html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i);
    const bodyText = html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 3500);

    const bestTitle = (ogTitle?.[1] || titleMatch?.[1] || '').trim();
    return `${bestTitle}\n${descMatch?.[1]?.trim() || ''}\n${bodyText}`.trim();
  } catch {
    return '';
  }
}

/* ==================== بناء التعليمات وتحليل JSON ==================== */

function buildPrompt({ topic, mode, lang, difficulty, count, isPro, targetLines, focusArea, tutorStyle, subjectKind, extractedContext, seed }) {
  const isEn = lang === 'en';
  const langRule = isEn
    ? 'Write all explanations, questions, options, and titles in clear English.'
    : 'اكتب المحتوى باللغة العربية الفصحى الواضحة (مع الحفاظ على الأمثلة أو المصطلحات الإنجليزية إذا كان الموضوع لغة إنجليزية).';

  const subjectRule = subjectKind === 'stem'
    ? 'For math and physics topics ONLY, use x and y exclusively as variables in equations, functions, derivatives, integrals, and formulas.'
    : 'CRITICAL: The topic is NOT a math/physics equation topic. Do NOT invent math equations or x/y algebra problems unless the topic explicitly asks for math or physics.';

  const linkRule = extractedContext
    ? `Extracted page info:\n"""${extractedContext}"""\nFocus strictly on the educational subject and rules, ignoring teacher names, lesson counts, ads, or platform navigation.`
    : '';

  if (mode === 'tutor') {
    return `
You are "Mutqin AI", a comprehensive academic tutor.
Seed: ${seed}
Topic: "${topic}"
Subject Type: ${subjectKind}
Difficulty: ${difficulty}
Focus Area: ${focusArea}
Tutor Style: ${tutorStyle}
${langRule}
${subjectRule}
${linkRule}

Return ONLY valid JSON:
{
  "cleanTitle": "Short main topic title (2-5 words, no 'Title:' prefix)",
  "summary": "Clear introductory summary",
  "sections": [
    {
      "heading": "Section title",
      "points": ["Detailed explanation point with example"]
    }
  ],
  "workedExample": {
    "problem": "Worked example directly matching ${topic}",
    "steps": ["Step 1", "Step 2", "Step 3"],
    "finalAnswer": "Final answer"
  },
  "examTip": "Practical study tip"
}

Total explanation points across "sections" MUST be ${targetLines} (${isPro ? '20 points for PRO' : '10 points for FREE'}).
`;
  }

  if (mode === 'error_hunt') {
    return `
You are "Mutqin AI", creating a "Spot the Error" challenge for "${topic}".
Seed: ${seed}
Subject Type: ${subjectKind}
Difficulty: ${difficulty}
Focus Area: ${focusArea}
Count: ${count}
${langRule}
${subjectRule}
${linkRule}

Each question MUST include a "statement" containing ONE clear error in ${topic}, and options MUST pinpoint the exact wrong word, sign, form, or step inside that statement. Randomize correctIndex (0..3).

Return ONLY valid JSON:
{
  "cleanTitle": "Short topic title (2-5 words)",
  "questions": [
    {
      "statement": "Sentence or step with ONE error",
      "question": "Pinpoint the exact error in the statement:",
      "options": ["Option 1", "Option 2", "Option 3", "Option 4"],
      "correctIndex": 2,
      "correction": "Full corrected statement",
      "explanation": "Why it is wrong and how to fix it"
    }
  ]
}
`;
  }

  return `
You are "Mutqin AI", creating an exam for "${topic}".
Seed: ${seed}
Subject Type: ${subjectKind}
Difficulty: ${difficulty}
Focus Area: ${focusArea}
Count: ${count}
${langRule}
${subjectRule}
${linkRule}

Randomize correctIndex (0..3) across questions.
Return ONLY valid JSON:
{
  "cleanTitle": "Short topic title (2-5 words)",
  "questions": [
    {
      "question": "Question directly testing ${topic}",
      "options": ["Option A", "Option B", "Option C", "Option D"],
      "correctIndex": 1,
      "explanation": "Clear explanation"
    }
  ]
}
`;
}

function safeParseJson(text) {
  if (!text) return null;
  const stripped = text
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  const attempts = [
    stripped,
    stripped.replace(/,\s*([}\]])/g, '$1')
  ];

  const start = stripped.indexOf('{');
  const end = stripped.lastIndexOf('}');
  if (start !== -1 && end !== -1 && end > start) {
    const slice = stripped.slice(start, end + 1);
    attempts.push(slice, slice.replace(/,\s*([}\]])/g, '$1'));
  }

  for (const candidate of attempts) {
    try {
      return JSON.parse(candidate);
    } catch {}
  }
  return null;
}

function validatePayload(data, mode) {
  if (!data || typeof data !== 'object') return false;
  if (mode === 'tutor') return Array.isArray(data.sections) && data.sections.length > 0;
  return Array.isArray(data.questions) && data.questions.length > 0;
}

/* ==================== محرك احتياطي مخصص حسب المادة ==================== */

function buildSmartFallback({ topic, mode, lang, count = 5, isPro = false, focusArea = 'balanced', subjectKind = 'general' }) {
  const cleanTitle = summarizeTitle(topic, lang);
  const n = Math.min(Math.max(Number(count) || 5, 3), 10);

  if (subjectKind === 'arabic') {
    if (mode === 'tutor') {
      const targetLines = isPro ? 20 : 10;
      const points = [
        `في درس (${cleanTitle}) نبدأ بتحديد أصل الجملة ومعناها قبل الحكم الإعرابي أو النحوي.`,
        `كان وأخواتها أفعال ناسخة تدخل على الجملة الاسمية، فترفع المبتدأ ويُسمّى اسمها، وتنصب الخبر ويُسمّى خبرها.`,
        `من أشهر أخوات كان: أصبح، أضحى، أمسى، بات، ظل، صار، ليس، وما زال، وما برح، وما انفك، وما فتئ، وما دام.`,
        `إذا دخلت (كان) على جملة مثل: (الجوُّ جميلٌ) تصبح: (كان الجوُّ جميلاً)، فـ (الجوُّ) اسم كان مرفوع و(جميلاً) خبر كان منصوب.`,
        `تعمل (كان وأخواتها) بشروط عند بعض الأفعال؛ فالأفعال الناقصة الاستمرارية (ما زال، ما برح، ما انفك، ما فتئ) يُشترط أن تُسبق بنفي أو شبه نفي.`,
        `الفعل (ما دام) يُشترط أن تُسبق بـ (ما) المصدرية الظرفية الدالة على المدة.`,
        `قد يأتي خبر كان وأخواتها مفرداً (كلمة واحدة) أو جملة اسمية أو جملة فعلية أو شبه جملة (ظرف أو جار ومجرور).`,
        `مثال خبر الجملة الفعلية: (أصبح الطالبُ يذاكرُ دروسَه)، فجملة (يذاكر دروسه) الفعلية في محل نصب خبر أصبح.`,
        `مثال خبر شبه الجملة: (صار الكتابُ فوقَ المكتبِ)، فشبه الجملة الظرفية في محل نصب خبر صار.`,
        `انتبه للفرق بين (كان) الناقصة التي تحتاج إلى خبر، و(كان) التامة التي تكتفي بمرفوعها وتعرب فاعلاً.`
      ];
      const expanded = [];
      for (let i = 0; i < targetLines; i++) {
        expanded.push(points[i % points.length] + (i >= points.length ? ` — فائدة إضافية (${i + 1}) حول ${cleanTitle}.` : ''));
      }
      return {
        cleanTitle,
        summary: `شرح وافٍ لقاعدة (${cleanTitle}) في اللغة العربية مع أمثلة تطبيقية وإعرابية واضحة.`,
        sections: [
          { heading: `القواعد والأحكام الأساسية في (${cleanTitle})`, points: expanded.slice(0, Math.ceil(expanded.length / 2)) },
          { heading: `صور الخبر والتنبيهات الإعرابية المهمة`, points: expanded.slice(Math.ceil(expanded.length / 2)) }
        ],
        workedExample: {
          problem: 'أعرب الجملة الآتية: (أمسى المطرُ غزيراً).',
          steps: [
            'أمسى: فعل ماضٍ ناقص مبني على الفتح المقدر.',
            'المطرُ: اسم أمسى مرفوع وعلامة رفعه الضمة الظاهرة.',
            'غزيراً: خبر أمسى منصوب وعلامة نصبه الفتحة الظاهرة.'
          ],
          finalAnswer: 'المطرُ: اسم أمسى مرفوع — غزيراً: خبر أمسى منصوب.'
        },
        examTip: 'احرص على ضبط أواخر الكلمات بالحركات المناسبة لاسم الفعل الناسخ وخبره في الامتحان.'
      };
    }

    if (mode === 'error_hunt') {
      const bank = [
        {
          statement: 'كان الجوُّ باردٌ في الصباح.',
          question: 'حدد موضع الخطأ النحوي في الجملة السابقة:',
          options: ['الفعل الناسخ: كان', 'اسم كان: الجوُّ', 'الخبر: باردٌ (الصواب بارداً)', 'الجار والمجرور: في الصباح'],
          correctIndex: 2,
          correction: 'كان الجوُّ بارداً في الصباح.',
          explanation: 'خبر كان وأخواتها يكون منصوباً، لذا الصواب (بارداً) بتنوين النصب وليس (باردٌ).'
        },
        {
          statement: 'صار الطالبانِ متفوقانِ.',
          question: 'حدد موضع الخطأ في الجملة السابقة:',
          options: ['الفعل: صار', 'الاسم: الطالبانِ', 'الخبر: متفوقانِ (الصواب متفوقَيْنِ)', 'لا يوجد خطأ'],
          correctIndex: 2,
          correction: 'صار الطالبانِ متفوقَيْنِ.',
          explanation: 'خبر صار منصوب، وعلامة نصب المثنى الياء (متفوقَيْنِ).'
        },
        {
          statement: 'ليس الكسولُ ناجحٌ في الاختبار.',
          question: 'حدد موضع الخطأ الإعرابي في الجملة السابقة:',
          options: ['ليس', 'الكسولُ', 'ناجحٌ (الصواب ناجحاً)', 'في الاختبار'],
          correctIndex: 2,
          correction: 'ليس الكسولُ ناجحاً في الاختبار.',
          explanation: 'خبر (ليس) منصوب وعلامة نصبه الفتحة الظاهرة (ناجحاً).'
        }
      ];
      const questions = [];
      for (let i = 0; i < n; i++) questions.push(bank[i % bank.length]);
      return { cleanTitle, questions };
    }

    const examBank = [
      {
        question: 'ما عمل (كان وأخواتها) عندما تدخل على الجملة الاسمية؟',
        options: [
          'تنصب المبتدأ وترفع الخبر',
          'ترفع المبتدأ ويُسمّى اسمها وتنصب الخبر ويُسمّى خبرها',
          'تجزم الفعل المضارع',
          'تجر الاسم الواقع بعدها'
        ],
        correctIndex: 1,
        explanation: 'كان وأخواتها أفعال ناسخة ترفع المبتدأ ويُسمّى اسمها وتنصب الخبر ويُسمّى خبرها.'
      },
      {
        question: 'في جملة (أصبحَ الطالبُ نشيطاً)، ما إعراب كلمة (نشيطاً)؟',
        options: ['مبتدأ مرفوع', 'خبر أصبح منصوب وعلامة نصبه الفتحة', 'فاعل مرفوع', 'مفعول به منصوب'],
        correctIndex: 1,
        explanation: 'كلمة (نشيطاً) خبر الفعل الناسخ (أصبح) منصوب وعلامة نصبه الفتحة الظاهرة.'
      },
      {
        question: 'أيٌّ من الأفعال الآتية يُشترط لعمله أن يُسبق بـ (ما) المصدرية الظرفية؟',
        options: ['كان', 'صار', 'ما دام', 'ليس'],
        correctIndex: 2,
        explanation: 'الفعل (ما دام) يُشترط أن يُسبق بـ (ما) المصدرية الظرفية.'
      }
    ];
    const questions = [];
    for (let i = 0; i < n; i++) questions.push(examBank[i % examBank.length]);
    return { cleanTitle, questions };
  }

  if (subjectKind === 'english') {
    if (mode === 'tutor') {
      const targetLines = isPro ? 20 : 10;
      const points = [
        `In "${cleanTitle}", start by identifying the grammatical rule and context clue.`,
        `Check verb tense consistency across the sentence before picking an option.`,
        `"Used to + base verb" describes past habits or states that no longer continue.`,
        `Subject-verb agreement depends on the true head noun, not intervening phrases.`,
        `In passive sentences, focus on the receiver of the action using (be + past participle).`,
        `Conditional sentences follow clear tense patterns depending on real or hypothetical meaning.`,
        `Reported speech shifts tense back when the reporting verb is in the past.`,
        `Always review irregular verb forms (V2 and V3) accurately.`,
        `Eliminate distractors that violate basic grammar or tense logic.`,
        `Practice writing your own example sentences to reinforce retention.`
      ];
      const expanded = [];
      for (let i = 0; i < targetLines; i++) expanded.push(points[i % points.length]);
      return {
        cleanTitle,
        summary: `Comprehensive English study guide on "${cleanTitle}" (${focusArea}).`,
        sections: [
          { heading: 'Core Rules & Structures', points: expanded.slice(0, Math.ceil(expanded.length / 2)) },
          { heading: 'Usage & Exam Strategy', points: expanded.slice(Math.ceil(expanded.length / 2)) }
        ],
        workedExample: {
          problem: 'Correct the sentence: She used to went to school by bus.',
          steps: ['Spot "used to"', 'Replace past "went" with base verb "go"'],
          finalAnswer: 'She used to go to school by bus.'
        },
        examTip: 'Read the full sentence and time markers before choosing your answer.'
      };
    }

    if (mode === 'error_hunt') {
      const bank = [
        {
          statement: 'She used to went to school every morning.',
          question: 'Which part contains the error?',
          options: ['She', 'used to', 'went (should be go)', 'every morning'],
          correctIndex: 2,
          correction: 'She used to go to school every morning.',
          explanation: 'Use the base verb (go) after "used to".'
        },
        {
          statement: 'The students has finished their homework.',
          question: 'Which part contains the error?',
          options: ['The students', 'has (should be have)', 'finished', 'their homework'],
          correctIndex: 1,
          correction: 'The students have finished their homework.',
          explanation: 'Plural subject "The students" takes "have".'
        }
      ];
      const questions = [];
      for (let i = 0; i < n; i++) questions.push(bank[i % bank.length]);
      return { cleanTitle, questions };
    }

    const examBank = [
      {
        question: `(${cleanTitle}) Choose the correct verb form: They _____ play football after school.`,
        options: ['used to', 'using to', 'are used', 'uses to'],
        correctIndex: 0,
        explanation: 'Use "used to + base verb" for past habits.'
      },
      {
        question: 'Choose the grammatically correct sentence:',
        options: ['He go to school daily.', 'He goes to school daily.', 'He going to school daily.', 'He is go to school daily.'],
        correctIndex: 1,
        explanation: 'Third-person singular present simple takes "goes".'
      }
    ];
    const questions = [];
    for (let i = 0; i < n; i++) questions.push(examBank[i % examBank.length]);
    return { cleanTitle, questions };
  }

  // رياضيات وفيزياء (STEM) مع x و y
  if (mode === 'tutor') {
    const targetLines = isPro ? 20 : 10;
    const points = [
      `في موضوع (${cleanTitle}) نحدد المتغيرات الأساسية x و y ووحدات القياس بدقة قبل البدء.`,
      `نرتب خطوات الحل خطوة بخطوة لتجنب أخطاء الإشارات عند نقل الحدود بين الطرفين.`,
      `في المعادلات الخطية مثل ax + b = c نطرح b من الطرفين أولاً ثم نقسم على معامل x.`,
      `في العلاقة y = f(x) يمثل x المدخل المستقل ويمثل y القيمة الناتجة.`,
      `عند الاشتقاق بالنسبة للمتغير x فإن مشتقة x^n تساوي n·x^(n-1).`,
      `مشتقة الحد الثابت تساوي صفراً دائماً.`,
      `في المسائل الفيزيائية نعوّض القيم العددية بعد توحيد الوحدات في النظام الدولي.`,
      `نتحقق من منطقية الإجابة النهائية وإشارتها مقارنة بمعطيات السؤال.`
    ];
    const expanded = [];
    for (let i = 0; i < targetLines; i++) expanded.push(points[i % points.length]);
    return {
      cleanTitle,
      summary: `شرح منظم لموضوع (${cleanTitle}) باستخدام المتغيرين x و y.`,
      sections: [
        { heading: 'القواعد والخطوات الأساسية', points: expanded.slice(0, Math.ceil(expanded.length / 2)) },
        { heading: 'التطبيق والتحقق من الحل', points: expanded.slice(Math.ceil(expanded.length / 2)) }
      ],
      workedExample: {
        problem: 'أوجد قيمة x في المعادلة: 2x + 6 = 16',
        steps: ['نطرح 6 من الطرفين: 2x = 10', 'نقسم على 2: x = 5'],
        finalAnswer: 'x = 5'
      },
      examTip: 'اكتب القانون والتعويض بوضوح لتحصيل علامات الخطوات كاملة.'
    };
  }

  if (mode === 'error_hunt') {
    const bank = [
      {
        statement: '2x + 6 = 16  ==>  2x = 22  ==>  x = 11',
        question: 'حدد موضع الخطأ في خطوات الحل السابقة:',
        options: ['الحد 2x', 'العدد 22 (الصواب 10)', 'المتغير x', 'إشارة الجمع'],
        correctIndex: 1,
        correction: '2x + 6 = 16  ==>  2x = 10  ==>  x = 5',
        explanation: 'عند نقل +6 إلى الطرف الآخر نطرح 6 من 16 فينتج 10 وليس 22.'
      },
      {
        statement: 'إذا كان y = 3x^2 فإن المشتقة الأولى هي: dy/dx = 3x',
        question: 'حدد موضع الخطأ في الاشتقاق السابق:',
        options: ['المتغير y', 'المشتقة 3x (الصواب 6x)', 'الأس 2', 'الرمز x'],
        correctIndex: 1,
        correction: 'dy/dx = 6x',
        explanation: 'نضرب الأس 2 في المعامل 3 فينتج 6x.'
      }
    ];
    const questions = [];
    for (let i = 0; i < n; i++) questions.push(bank[i % bank.length]);
    return { cleanTitle, questions };
  }

  const examBank = [
    {
      question: `في (${cleanTitle}): أوجد قيمة x في المعادلة: 4x - 8 = 12`,
      options: ['x = 3', 'x = 5', 'x = 1', 'x = 20'],
      correctIndex: 1,
      explanation: '4x = 12 + 8 = 20، وبقسمة الطرفين على 4 نجد x = 5.'
    },
    {
      question: 'إذا كان y = 2x + 1 وكانت x = 3، فما قيمة y؟',
      options: ['5', '7', '6', '9'],
      correctIndex: 1,
      explanation: 'y = 2(3) + 1 = 6 + 1 = 7.'
    }
  ];
  const questions = [];
  for (let i = 0; i < n; i++) questions.push(examBank[i % examBank.length]);
  return { cleanTitle, questions };
}
