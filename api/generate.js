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
      service: 'Mutqin AI Engine Final',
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
    const linkInfo = detectedUrl ? await inspectUrl(detectedUrl) : { title: '', description: '', text: '', slugHint: '' };

    const rawSubject =
      cleanNoise(topic.replace(detectedUrl || '', '').trim()) ||
      (pdfData?.name ? cleanNoise(pdfData.name.replace(/\.pdf$/i, '')) : '') ||
      cleanNoise(linkInfo.title) ||
      cleanNoise(linkInfo.description) ||
      cleanNoise(linkInfo.slugHint) ||
      (lang === 'ar' ? 'موضوع دراسي' : 'Study Topic');

    const cleanTitle = makeCleanTitle(rawSubject, lang);
    const subjectType = classifySubject(`${rawSubject} ${linkInfo.slugHint} ${linkInfo.title} ${linkInfo.description} ${linkInfo.text}`, lang);
    const targetPoints = isPro ? 20 : 10;
    const safeCount = Math.min(Math.max(Number(count) || 5, 3), 12);
    const seed = Math.floor(Math.random() * 1000000);

    if (!apiKey) {
      return res.status(200).json({
        fallback: true,
        warning: lang === 'ar'
          ? `لم يتم ضبط مفتاح GEMINI_API_KEY في Vercel — تم إنشاء محتوى مخصص لموضوع "${cleanTitle}".`
          : `GEMINI_API_KEY is not configured on Vercel — generated content tailored to "${cleanTitle}".`,
        data: buildDynamicFallback({
          topic: cleanTitle,
          rawTopic: rawSubject,
          mode,
          lang,
          difficulty,
          count: safeCount,
          targetPoints,
          focusArea,
          tutorStyle,
          subjectType,
          linkInfo,
          seed
        })
      });
    }

    const prompt = buildPrompt({
      topic: rawSubject,
      cleanTitle,
      mode,
      lang,
      difficulty,
      count: safeCount,
      targetPoints,
      focusArea,
      tutorStyle,
      subjectType,
      linkInfo,
      seed
    });

    const parts = [{ text: prompt }];
    if (imageData?.base64 && imageData?.mimeType) {
      parts.push({ inlineData: { mimeType: imageData.mimeType, data: imageData.base64 } });
    }
    if (pdfData?.base64 && pdfData?.mimeType) {
      parts.push({ inlineData: { mimeType: pdfData.mimeType, data: pdfData.base64 } });
    }
    if (audioData?.base64 && audioData?.mimeType) {
      parts.push({ inlineData: { mimeType: audioData.mimeType, data: audioData.base64 } });
    }

    const candidates = [
      { ver: 'v1beta', model: 'gemini-2.5-flash' },
      { ver: 'v1beta', model: 'gemini-2.5-flash-lite' },
      { ver: 'v1beta', model: 'gemini-2.0-flash' },
      { ver: 'v1', model: 'gemini-2.5-flash' }
    ];

    let lastError = '';

    for (const item of candidates) {
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 25000);

        const response = await fetch(
          `https://generativelanguage.googleapis.com/${item.ver}/models/${item.model}:generateContent?key=${apiKey}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: controller.signal,
            body: JSON.stringify({
              contents: [{ parts }],
              generationConfig: {
                temperature: 0.85,
                topP: 0.95,
                maxOutputTokens: isPro ? 4096 : 3000,
                responseMimeType: 'application/json'
              }
            })
          }
        );

        clearTimeout(timeout);

        if (!response.ok) {
          const errText = await response.text().catch(() => '');
          lastError = `${item.model} (${response.status}): ${errText.slice(0, 100)}`;
          continue;
        }

        const jsonResp = await response.json();
        const textOut = jsonResp?.candidates?.[0]?.content?.parts?.[0]?.text || '';
        const parsed = parseJsonSafe(textOut);

        if (parsed && isValidOutput(parsed, mode)) {
          parsed.cleanTitle = makeCleanTitle(parsed.cleanTitle || cleanTitle, lang);
          parsed.modelUsed = `${item.ver}/${item.model}`;
          return res.status(200).json({
            fallback: false,
            modelUsed: parsed.modelUsed,
            data: parsed
          });
        }

        lastError = `${item.model}: unexpected response shape`;
      } catch (err) {
        lastError = `${item.model}: ${err.name === 'AbortError' ? 'timeout' : err.message}`;
      }
    }

    return res.status(200).json({
      fallback: true,
      warning: lang === 'ar'
        ? `تم توليد محتوى مخصص لموضوع "${cleanTitle}" عبر المحرك الذكي البديل (${lastError || 'تعذر إتمام الاتصال المباشر'}).`
        : `Generated content tailored to "${cleanTitle}" via smart engine (${lastError || 'direct connection incomplete'}).`,
      data: buildDynamicFallback({
        topic: cleanTitle,
        rawTopic: rawSubject,
        mode,
        lang,
        difficulty,
        count: safeCount,
        targetPoints,
        focusArea,
        tutorStyle,
        subjectType,
        linkInfo,
        seed
      })
    });
  } catch (err) {
    return res.status(200).json({
      fallback: true,
      warning: `تنبيه: ${err.message}`,
      data: buildDynamicFallback({
        topic: 'مراجعة دراسية',
        rawTopic: 'مراجعة دراسية',
        mode: 'tutor',
        lang: 'ar',
        difficulty: 'medium',
        count: 5,
        targetPoints: 10,
        focusArea: 'balanced',
        tutorStyle: 'detailed',
        subjectType: 'general',
        linkInfo: { title: '', description: '', text: '', slugHint: '' },
        seed: Date.now()
      })
    });
  }
}

/* ==================== استخراج وتحليل المدخلات ==================== */

function extractFirstUrl(text) {
  if (!text) return '';
  const match = String(text).match(/https?:\/\/[^\s"'<>]+/i);
  return match ? match[0] : '';
}

function extractSlug(url) {
  try {
    const parsed = new URL(url);
    const decoded = decodeURIComponent(`${parsed.pathname} ${parsed.search}`);
    return decoded
      .replace(/[\/\-_+?=&%#]+/g, ' ')
      .replace(/\b(https?|www|com|jo|org|net|watch|v|course|courses|lesson|lessons|joacademy|youtube|php|html|aspx|index)\b/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 90);
  } catch {
    return '';
  }
}

function cleanNoise(str) {
  if (!str) return '';
  return String(str)
    .replace(/^(title|description|content)\s*:\s*/i, '')
    .replace(/\b[A-Za-z;,\[\]\/\\']{7,}\b/g, (token) => (/^[A-Za-z]+$/.test(token) ? token : ''))
    .replace(/\s+/g, ' ')
    .trim();
}

function makeCleanTitle(raw, lang) {
  const cleaned = cleanNoise(raw)
    .replace(/(شرح|اسئلة|أسئلة|فقرات|وحل|كامل|مفصل|لوسمحت|أريد|اريد|اعطني|قاعدة|درس)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return lang === 'ar' ? 'موضوع دراسي' : 'Study Topic';
  return cleaned.split(' ').slice(0, 6).join(' ');
}

function classifySubject(text, lang) {
  const lower = String(text || '').toLowerCase();
  if (/كان وأخواتها|إن وأخواتها|نحو|إعراب|اعراب|بلاغة|صرف|عروض|مبتدأ|خبر|فاعل|مفعول|عربي|تخصص|أدب|قواعد اللغة العربية/.test(lower)) {
    return 'arabic';
  }
  if (/رياضيات|معادلة|معادلات|جبر|هندسة|تفاضل|تكامل|مشتقة|اقتران|دالة|مصفوفات|احتمالات|math|algebra|calculus|equation|derivative|integral|geometry/.test(lower)) {
    return 'math';
  }
  if (/فيزياء|physics|سرعة|تسارع|قوة|نيوتن|كهرباء|مقاومة|طاقة|موجات|بصريات|ديناميكا|حرارة|زخم|شغل|تيار|جهد/.test(lower)) {
    return 'physics';
  }
  if (/english|grammar|tense|used to|passive|reported|conditional|modal|verb|noun|adjective|vocabulary|reading|writing/.test(lower) || lang === 'en') {
    return 'english';
  }
  return 'general';
}

async function inspectUrl(url) {
  const slugHint = extractSlug(url);
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'ar-JO,ar;q=0.9,en-US;q=0.8,en;q=0.7'
      }
    });
    clearTimeout(timer);
    if (!res.ok) return { title: '', description: '', text: '', slugHint };

    const html = await res.text();
    const ogTitle = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i);
    const titleTag = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const descTag = html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i);
    const bodyText = html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 3500);

    return {
      title: (ogTitle?.[1] || titleTag?.[1] || '').trim(),
      description: (descTag?.[1] || '').trim(),
      text: bodyText,
      slugHint
    };
  } catch {
    return { title: '', description: '', text: '', slugHint };
  }
}

/* ==================== بناء التعليمات حسب الموضوع الحقيقي ==================== */

function buildPrompt({ topic, cleanTitle, mode, lang, difficulty, count, targetPoints, focusArea, tutorStyle, subjectType, linkInfo, seed }) {
  const isEn = lang === 'en';
  const langInstruction = isEn
    ? 'Write all content, titles, questions, options, and explanations in clear English.'
    : 'اكتب المحتوى والأسئلة والخيارات والشروحات باللغة العربية الواضحة (مع الحفاظ على الجمل أو المصطلحات الإنجليزية إذا كان الموضوع لغة إنجليزية).';

  const subjectConstraint = subjectType === 'math'
    ? 'For math topics, use x and y as standard algebraic/function variables.'
    : 'CRITICAL: Stay strictly faithful to the user topic and subject. Do NOT insert unrelated math equations or random variables when the topic is Arabic, English, physics concepts, or general study.';

  const linkContext = (linkInfo.title || linkInfo.description || linkInfo.text || linkInfo.slugHint)
    ? `Source Link Details:\nTitle: ${linkInfo.title}\nDescription: ${linkInfo.description}\nPath/Slug: ${linkInfo.slugHint}\nExcerpt: ${linkInfo.text.slice(0, 1800)}\nFocus strictly on the educational lesson/topic, ignoring ads, login text, teacher names, or lesson counts.`
    : '';

  if (mode === 'tutor') {
    return `
You are "Mutqin AI", an intelligent academic tutor.
Random Seed: ${seed}
User Topic / Input: "${topic}"
Clean Title: "${cleanTitle}"
Subject Type: "${subjectType}"
Difficulty: "${difficulty}"
Focus Area: "${focusArea}"
Tutor Style: "${tutorStyle}"
${langInstruction}
${subjectConstraint}
${linkContext}

Return ONLY valid JSON:
{
  "cleanTitle": "Short clear topic title (2-5 words)",
  "summary": "Clear overview directly about ${cleanTitle}",
  "sections": [
    {
      "heading": "Section heading about ${cleanTitle}",
      "points": ["Clear meaningful explanation point directly about ${cleanTitle}"]
    }
  ],
  "workedExample": {
    "problem": "Concrete example or exercise directly about ${cleanTitle}",
    "steps": ["Step 1", "Step 2", "Step 3"],
    "finalAnswer": "Final answer"
  },
  "examTip": "Helpful tip directly about ${cleanTitle}"
}

CRITICAL: Total items across all "points" arrays in "sections" MUST equal ${targetPoints} meaningful, distinct points directly about "${topic}".
`;
  }

  if (mode === 'error_hunt') {
    return `
You are "Mutqin AI", generating a "Spot the Error" challenge strictly about "${topic}".
Random Seed: ${seed}
Clean Title: "${cleanTitle}"
Subject Type: "${subjectType}"
Difficulty: "${difficulty}"
Focus Area: "${focusArea}"
Count: ${count}
${langInstruction}
${subjectConstraint}
${linkContext}

Every item MUST have a "statement" directly related to "${topic}" containing ONE error, and "options" must pinpoint the exact wrong word, sign, form, or part inside that statement. Randomize "correctIndex" (0..3).

Return ONLY valid JSON:
{
  "cleanTitle": "Short clear topic title (2-5 words)",
  "questions": [
    {
      "statement": "Statement/sentence/step about ${cleanTitle} with ONE error",
      "question": "Identify the exact error in the statement:",
      "options": ["Option 1", "Option 2", "Option 3", "Option 4"],
      "correctIndex": 2,
      "correction": "Corrected statement",
      "explanation": "Clear explanation of the error and fix"
    }
  ]
}
`;
  }

  return `
You are "Mutqin AI", creating exam questions strictly about "${topic}".
Random Seed: ${seed}
Clean Title: "${cleanTitle}"
Subject Type: "${subjectType}"
Difficulty: "${difficulty}"
Focus Area: "${focusArea}"
Count: ${count}
${langInstruction}
${subjectConstraint}
${linkContext}

Every question MUST test real understanding of "${topic}". Randomize "correctIndex" (0..3) across questions.

Return ONLY valid JSON:
{
  "cleanTitle": "Short clear topic title (2-5 words)",
  "questions": [
    {
      "question": "Question directly about ${cleanTitle}",
      "options": ["Option A", "Option B", "Option C", "Option D"],
      "correctIndex": 1,
      "explanation": "Clear explanation"
    }
  ]
}
`;
}

function parseJsonSafe(raw) {
  if (!raw) return null;
  const cleaned = String(raw)
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  const tries = [cleaned, cleaned.replace(/,\s*([}\]])/g, '$1')];
  const first = cleaned.indexOf('{');
  const last = cleaned.lastIndexOf('}');
  if (first !== -1 && last !== -1 && last > first) {
    const sub = cleaned.slice(first, last + 1);
    tries.push(sub, sub.replace(/,\s*([}\]])/g, '$1'));
  }

  for (const t of tries) {
    try {
      return JSON.parse(t);
    } catch {}
  }
  return null;
}

function isValidOutput(data, mode) {
  if (!data || typeof data !== 'object') return false;
  if (mode === 'tutor') {
    return Array.isArray(data.sections) && data.sections.some(s => Array.isArray(s.points) && s.points.length > 0);
  }
  return Array.isArray(data.questions) && data.questions.length > 0;
}

/* ==================== محرك احتياطي يبني المحتوى حول الموضوع الفعلي ==================== */

function buildDynamicFallback({ topic, rawTopic, mode, lang, difficulty, count, targetPoints, focusArea, tutorStyle, subjectType, linkInfo, seed }) {
  const title = makeCleanTitle(topic || rawTopic, lang);
  const subjectText = rawTopic || title;
  const isEn = lang === 'en';
  const n = Math.min(Math.max(Number(count) || 5, 3), 10);

  // حالة خاصة وواضحة لقاعدة كان وأخواتها
  const isKana = /كان وأخواتها|كان و اخواتها|أخوات كان|اخوات كان/.test(subjectText);

  if (mode === 'tutor') {
    let pointsPool = [];

    if (isKana) {
      pointsPool = [
        'كان وأخواتها أفعال ناسخة تدخل على الجملة الاسمية فتُبقي المبتدأ مرفوعاً ويُسمّى اسمها، وتنصب الخبر ويُسمّى خبرها.',
        'من أشهر أخوات كان: أصبح، أضحى، أمسى، بات، ظل، صار، ليس، وما زال، وما برح، وما انفك، وما فتئ، وما دام.',
        'مثال مباشر: الجملة الاسمية (الكتابُ مفيدٌ) تصبح بعد دخول (كان): (كان الكتابُ مفيداً).',
        'في مثال (أصبح الجوُّ معتدلاً): (أصبح) فعل ماضٍ ناقص، و(الجوُّ) اسم أصبح مرفوع، و(معتدلاً) خبر أصبح منصوب.',
        'تُسمّى هذه الأفعال (ناسخة) لأنها تغيّر حكم الخبر من الرفع إلى النصب، وتُسمّى (ناقصة) لأنها تحتاج إلى خبر لتتم الفائدة مع اسمها.',
        'الأفعال (ما زال، ما برح، ما انفك، ما فتئ) تفيد الاستمرار، ويُشترط لعملها أن تُسبق بنفي أو نهي أو دعاء.',
        'الفعل (ما دام) يفيد بيان المدة، ويُشترط لعمله أن تُسبق بـ (ما) المصدرية الظرفية.',
        'الفعل (ليس) يفيد النفي، والفعل (صار) يفيد التحوّل من حال إلى حال مثل: (صار الطينُ إبريقاً).',
        'الأفعال (أصبح، أضحى، أمسى، بات) ترتبط بأوقات محددة من اليوم، وقد تأتي بمعنى التحوّل أو الصيرورة في السياق.',
        'يأتي خبر كان وأخواتها مفرداً مثل (معتدلاً)، أو جملة فعلية مثل (ظلّ الطالبُ يكتبُ)، أو جملة اسمية، أو شبه جملة.',
        'إذا جاء الخبر جملة فعلية أو اسمية أو شبه جملة يكون في محل نصب خبر الفعل الناسخ.',
        'إذا اتصل ضمير رفع متحرك أو واو الجماعة أو ألف الاثنين بالفعل الناسخ، يكون الضمير في محل رفع اسمها مثل: (كنتُ مجتهداً).',
        'إذا اتصل ضمير نصب بالفعل الناسخ مثل (كانوا مجتهدين) فواو الجماعة اسم كان، أما إذا جاء ضمير في محل نصب خبر فله إعرابه الخاص.',
        'قد يتقدم خبر كان وأخواتها على اسمها وجوباً أو جوازاً بحسب نوع الخبر واسمها في الجملة.',
        'انتبه للفرق بين (كان) الناقصة التي تحتاج إلى خبر، و(كان) التامة التي تكتفي بفاعلها ولا تحتاج إلى خبر.',
        'عند إعراب الاسم الواقع بعد الفعل الناسخ، نسأل: من الذي اتصف أو تحوّل؟ لنحدد اسمها بدقة.',
        'عند إعراب الخبر، نسأل: ما الذي أخبرنا به عن اسم الفعل الناسخ؟ لنحدد خبرها المنصوب.',
        'في الامتحانات يكثر سؤال تحويل الخبر المفرد إلى جملة فعلية أو العكس مثل: (أصبح الطالبُ مجتهداً ◄ أصبح الطالبُ يجتهدُ).',
        'احرص دائماً على ضبط أواخر الكلمات بالحركات الصحيحة: الضمة أو علامة الرفع للاسم، والفتحة أو علامة النصب للخبر.',
        'مراجعة أمثلة متنوعة من الكتاب والامتحانات السابقة تثبّت قاعدة كان وأخواتها وتمنع الخلط بينها وبين إن وأخواتها.'
      ];
    } else if (subjectType === 'arabic') {
      pointsPool = [
        `يُعد موضوع (${subjectText}) من المحاور الأساسية في اللغة العربية التي تعتمد على فهم المعنى والوظيفة في الجملة.`,
        `نبدأ في دراسة (${subjectText}) بتحديد نوع الكلمة أو التركيب ودوره النحوي أو البلاغي أو الصرفي.`,
        `الاعتماد على فهم السياق أولاً أضمن من الحفظ المجرد عند التعامل مع قواعد (${subjectText}).`,
        `نميّز بين العلامات الأصلية والعلامات الفرعية بدقة عند تحليل الأمثلة الواردة في (${subjectText}).`,
        `تطبيق القاعدة على جمل قصيرة ومتنوعة يساعد على ترسيخ حكم (${subjectText}) بسرعة.`,
        `ننتبه إلى الضبط بالحركات والتشكيل لأن تغيّر الحركة قد يغيّر المعنى أو الحكم في (${subjectText}).`,
        `نستبعد الخيارات المخالفة للقاعدة الأساسية في (${subjectText}) عند حل أسئلة الاختيار من متعدد.`,
        `مقارنة القاعدة بما يشبهها أو يختلف عنها في المنهج تمنع الخلط أثناء الامتحان.`,
        `قراءة الجملة كاملة من بدايتها إلى نهايتها تكشف الروابط والأدوات المؤثرة في (${subjectText}).`,
        `كتابة مثالين من إنشائك حول (${subjectText}) يختبر مدى استيعابك الحقيقي للدرس.`
      ];
      for (let i = pointsPool.length; i < 20; i++) {
        pointsPool.push(`نقطة تطبيقية إضافية (${i + 1}) لتعزيز إتقان قاعدة (${subjectText}) في التمارين والاختبارات.`);
      }
    } else if (subjectType === 'english') {
      pointsPool = [
        `In "${subjectText}", begin by identifying the main rule, structure, and context clues in the sentence.`,
        `Check time expressions and grammatical signals before selecting a tense or verb form in "${subjectText}".`,
        `Analyze the subject and verb relationship carefully so agreement rules in "${subjectText}" are respected.`,
        `Look for key structural patterns and exceptions commonly tested in "${subjectText}".`,
        `Eliminate grammatically incomplete or tense-mismatched options systematically.`,
        `Read the entire sentence rather than a single word when applying "${subjectText}".`,
        `Practice transforming sample sentences to master variations of "${subjectText}".`,
        `Watch out for irregular forms and spelling changes related to "${subjectText}".`,
        `Review your answer by re-reading the full corrected sentence aloud or silently.`,
        `Build a short personal note of common mistakes in "${subjectText}" before exams.`
      ];
      for (let i = pointsPool.length; i < 20; i++) {
        pointsPool.push(`Additional practice guideline (${i + 1}) for applying "${subjectText}" accurately in exams.`);
      }
    } else if (subjectType === 'math') {
      pointsPool = [
        `في موضوع (${subjectText}) نحدد المعطيات والمطلوب بدقة قبل اختيار القانون أو الطريقة المناسبة.`,
        `نكتب القاعدة أو العلاقة الرياضية بوضوح ثم نعوّض المعطيات خطوة بخطوة لتقليل الأخطاء.`,
        `ننتبه للإشارات الجبرية والعمليات الحسابية عند تبسيط الحدود أو نقلها.`,
        `في الدوال والعلاقات نحدد المتغير المستقل x والمتغير التابع y بدقة حسب نص المسألة.`,
        `نختبر صحة الناتج النهائي بالتعويض أو بمراجعة منطقية الحل.`,
        `تقسيم المسألة المركبة إلى خطوات صغيرة يجعل الحل أكثر وضوحاً وأسهل في المراجعة.`,
        `الانتباه للشروط والمجالات المحددة في السؤال يجنّبك الحلول الدخيلة أو الناقصة.`,
        `التدرب على مسائل متنوعة الأفكار حول (${subjectText}) يرفع سرعتك في الامتحان.`,
        `تنظيم الخطوات يمنحك علامات الحل حتى لو وقع خطأ بسيط في الحساب النهائي.`,
        `مراجعة القوانين المرتبطة بـ (${subjectText}) قبل بدء التدريب تختصر الكثير من الوقت.`
      ];
      for (let i = pointsPool.length; i < 20; i++) {
        pointsPool.push(`فائدة حل إضافية (${i + 1}) لمسائل (${subjectText}) وتجنب الأخطاء الشائعة.`);
      }
    } else {
      pointsPool = [
        `نبدأ في دراسة (${subjectText}) بفهم المفهوم الأساسي وتعريفه الدقيق وعلاقته بالمنهج.`,
        `نحدد العناصر أو العوامل الرئيسية المرتبطة بـ (${subjectText}) وكيفية ارتباط بعضها ببعض.`,
        `ربط المفاهيم النظرية في (${subjectText}) بأمثلة واقعية يسهّل تذكرها في الاختبار.`,
        `نفرق بين المصطلحات المتقاربة في (${subjectText}) حتى لا يحدث خلط بينها.`,
        `ننتبه للشروط والحالات الخاصة أو الاستثناءات إن وُجدت في (${subjectText}).`,
        `تلخيص الأفكار الرئيسية في (${subjectText}) على شكل نقاط مختصرة يسرّع المراجعة النهائية.`,
        `قراءة نص السؤال بعناية لتحديد المطلوب المباشر حول (${subjectText}) قبل الإجابة.`,
        `تجنب التسرع في اختيار الإجابة الأولى قبل قراءة جميع البدائل المتاحة.`,
        `الربط بين العناوين الفرعية في (${subjectText}) يعطيك صورة متكاملة للدرس.`,
        `اختبار نفسك بأسئلة متنوعة حول (${subjectText}) يكشف النقاط التي تحتاج مراجعة إضافية.`
      ];
      for (let i = pointsPool.length; i < 20; i++) {
        pointsPool.push(`إيضاح إضافي (${i + 1}) يعمّق فهمك لموضوع (${subjectText}) ويساعدك على استرجاعه بسهولة.`);
      }
    }

    const chosenPoints = [];
    for (let i = 0; i < targetPoints; i++) {
      chosenPoints.push(pointsPool[i % pointsPool.length]);
    }

    const half = Math.ceil(chosenPoints.length / 2);

    return {
      cleanTitle: title,
      summary: isEn
        ? `Study guide focused on "${subjectText}" (${difficulty} level, ${focusArea}, ${tutorStyle}).`
        : `شرح تعليمي مركز حول (${subjectText}) بمستوى (${difficulty}) يراعي (${focusArea}) بأسلوب (${tutorStyle}).`,
      sections: [
        {
          heading: isEn ? `Key Concepts in ${title}` : `المحور الأول: المفاهيم والأسس في (${title})`,
          points: chosenPoints.slice(0, half)
        },
        {
          heading: isEn ? `Application & Exam Insights for ${title}` : `المحور الثاني: التطبيق والتنبيهات في (${title})`,
          points: chosenPoints.slice(half)
        }
      ],
      workedExample: isKana
        ? {
            problem: 'أدخل (أصبح) على الجملة: (الطالبُ مجتهدٌ) ثم بيّن اسمها وخبرها.',
            steps: [
              'نُدخل الفعل الناسخ (أصبح) على الجملة الاسمية.',
              'يبقى (الطالبُ) مرفوعاً لأنه اسم أصبح.',
              'يُصبح (مجتهداً) منصوباً لأنه خبر أصبح.'
            ],
            finalAnswer: 'أصبح الطالبُ مجتهداً — الاسم: الطالبُ، الخبر: مجتهداً.'
          }
        : {
            problem: isEn ? `Apply "${subjectText}" to a clear exam-style example.` : `تطبيق عملي مباشر على (${subjectText}).`,
            steps: isEn
              ? [`Identify what "${subjectText}" requires.`, 'Apply the rule step by step.', 'Verify the final result against the prompt.']
              : [`تحديد المطلوب في (${subjectText}).`, 'تطبيق القاعدة أو الفكرة خطوة بخطوة.', 'التحقق من صحة النتيجة النهائية.'],
            finalAnswer: isEn ? `Completed example for ${title}.` : `تم تطبيق القاعدة بنجاح على (${title}).`
          },
      examTip: isEn
        ? `Focus on core definitions, rules, and common traps in ${title}.`
        : `ركّز على القاعدة الأساسية والحالات الخاصة في (${title}) وتجنب التسرع.`
    };
  }

  if (mode === 'error_hunt') {
    const errorBank = isKana
      ? [
          {
            statement: 'كان الجوُّ جميلٌ في الربيع.',
            question: 'حدد موضع الخطأ في الجملة السابقة:',
            options: ['الفعل الناسخ: كان', 'اسم كان: الجوُّ', 'الخبر: جميلٌ (الصواب جميلاً)', 'الجار والمجرور: في الربيع'],
            correctIndex: 2,
            correction: 'كان الجوُّ جميلاً في الربيع.',
            explanation: 'خبر كان يكون منصوباً، لذا الصواب (جميلاً) بتنوين الفتح وليس (جميلٌ).'
          },
          {
            statement: 'أصبحَ المجتهدانِ متفوقانِ.',
            question: 'حدد موضع الخطأ في الجملة السابقة:',
            options: ['أصبحَ', 'المجتهدانِ', 'متفوقانِ (الصواب متفوقَيْنِ)', 'لا يوجد خطأ'],
            correctIndex: 2,
            correction: 'أصبحَ المجتهدانِ متفوقَيْنِ.',
            explanation: 'خبر أصبح منصوب وعلامة نصبه الياء لأنه مثنى (متفوقَيْنِ).'
          },
          {
            statement: 'ليس المهملُ ناجحٌ في الامتحان.',
            question: 'حدد موضع الخطأ في الجملة السابقة:',
            options: ['ليس', 'المهملُ', 'ناجحٌ (الصواب ناجحاً)', 'في الامتحان'],
            correctIndex: 2,
            correction: 'ليس المهملُ ناجحاً في الامتحان.',
            explanation: 'خبر (ليس) منصوب وعلامة نصبه الفتحة الظاهرة (ناجحاً).'
          }
        ]
      : [
          {
            statement: `${subjectText} — خطأ شائع في تطبيق القاعدة الأساسية.`,
            question: isEn ? 'Pinpoint the part containing the error:' : 'حدد الجزء الذي يحتوي على الخطأ:',
            options: [
              isEn ? 'Topic reference' : 'الإشارة للموضوع',
              isEn ? 'Wrong rule application' : 'تطبيق القاعدة بشكل خاطئ',
              isEn ? 'Question wording' : 'صياغة السؤال',
              isEn ? 'Punctuation' : 'علامة الترقيم'
            ],
            correctIndex: 1,
            correction: isEn ? `Correct application of ${subjectText}.` : `التطبيق الصحيح لقاعدة (${subjectText}).`,
            explanation: isEn ? `The error comes from misapplying ${subjectText}.` : `الخطأ ناتج عن عدم تطبيق قاعدة (${subjectText}) بشكل صحيح.`
          }
        ];

    const questions = [];
    for (let i = 0; i < n; i++) {
      const base = errorBank[i % errorBank.length];
      const idx = (base.correctIndex + i) % 4;
      const rotated = [...base.options];
      const targetOpt = rotated[base.correctIndex];
      rotated.splice(base.correctIndex, 1);
      rotated.splice(idx, 0, targetOpt);
      questions.push({
        ...base,
        options: rotated,
        correctIndex: idx
      });
    }
    return { cleanTitle: title, questions };
  }

  // وضع الامتحان (exam)
  const examBank = isKana
    ? [
        {
          question: 'ما أثر (كان وأخواتها) عند دخولها على الجملة الاسمية؟',
          options: [
            'ترفع المبتدأ ويُسمّى اسمها وتنصب الخبر ويُسمّى خبرها',
            'تنصب المبتدأ وترفع الخبر',
            'تجزم الفعل المضارع',
            'تجر الاسم الواقع بعدها'
          ],
          correctIndex: 0,
          explanation: 'كان وأخواتها ترفع المبتدأ ويُسمّى اسمها وتنصب الخبر ويُسمّى خبرها.'
        },
        {
          question: 'في جملة (ظلّ المطرُ هاطلاً)، ما إعراب كلمة (هاطلاً)؟',
          options: ['مبتدأ مرفوع', 'خبر ظلّ منصوب وعلامة نصبه الفتحة', 'فاعل مرفوع', 'مضاف إليه مجرور'],
          correctIndex: 1,
          explanation: 'كلمة (هاطلاً) خبر الفعل الناسخ (ظلّ) منصوب وعلامة نصبه الفتحة الظاهرة.'
        },
        {
          question: 'أيٌّ من الأفعال الآتية يُشترط أن تُسبق بـ (ما) المصدرية الظرفية لكي تعمل؟',
          options: ['أصبح', 'ليس', 'ما دام', 'بات'],
          correctIndex: 2,
          explanation: 'الفعل (ما دام) يُشترط أن يُسبق بـ (ما) المصدرية الظرفية.'
        },
        {
          question: 'ما نوع الخبر في جملة: (بات الحارسُ يراقبُ المكانَ)؟',
          options: ['مفرد', 'جملة فعلية', 'شبه جملة ظرفية', 'جملة اسمية'],
          correctIndex: 1,
          explanation: 'الخبر هنا جملة فعلية (يراقب المكان) في محل نصب خبر بات.'
        }
      ]
    : [
        {
          question: isEn ? `Which statement best describes "${subjectText}"?` : `أي العبارات الآتية تعبّر بدقة عن (${subjectText})؟`,
          options: [
            isEn ? `Core principle of ${subjectText}` : `القاعدة أو المفهوم الأساسي في (${subjectText})`,
            isEn ? 'Unrelated detail' : 'معلومة لا ترتبط بالدرس',
            isEn ? 'Opposite rule' : 'عكس القاعدة المقررة',
            isEn ? 'Out-of-scope note' : 'إضافة خارج نطاق الموضوع'
          ],
          correctIndex: 0,
          explanation: isEn ? `This directly reflects the core idea of ${subjectText}.` : `هذا الخيار يمثل الفكرة الأساسية لدرس (${subjectText}).`
        },
        {
          question: isEn ? `What is the best first step when solving a question on "${subjectText}"?` : `ما الخطوة الأنسب عند الإجابة عن سؤال يخص (${subjectText})؟`,
          options: [
            isEn ? 'Guess without reading' : 'التخمين دون قراءة السؤال',
            isEn ? `Identify the rule and requirement in ${subjectText}` : `تحديد القاعدة والمطلوب في (${subjectText}) أولاً`,
            isEn ? 'Ignore conditions' : 'تجاهل المعطيات والشروط',
            isEn ? 'Skip verification' : 'عدم مراجعة النتيجة'
          ],
          correctIndex: 1,
          explanation: isEn ? `Identifying the rule and requirement in ${subjectText} leads to an accurate answer.` : `تحديد القاعدة والمطلوب في (${subjectText}) هو الأساس للوصول إلى إجابة صحيحة.`
        }
      ];

  const questions = [];
  for (let i = 0; i < n; i++) {
    const item = examBank[i % examBank.length];
    const targetPos = (item.correctIndex + i) % 4;
    const opts = [...item.options];
    const rightAns = opts[item.correctIndex];
    opts.splice(item.correctIndex, 1);
    opts.splice(targetPos, 0, rightAns);
    questions.push({
      question: item.question,
      options: opts,
      correctIndex: targetPos,
      explanation: item.explanation
    });
  }

  return { cleanTitle: title, questions };
}
