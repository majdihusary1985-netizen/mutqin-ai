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
      service: 'Mutqin AI Engine v3.0',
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
      customAdminKey = ''
    } = body;

    // التحقق من كود الأدمن عبر الخادم (اختياري للإدارة المتقدمة)
    const serverAdminCode = process.env.ADMIN_SECRET_CODE || 'MUTQIN2026';
    if (mode === 'verify_admin') {
      const valid = customAdminKey.trim() === serverAdminCode;
      return res.status(200).json({ valid });
    }

    if (!apiKey) {
      return res.status(200).json({
        fallback: true,
        warning: lang === 'ar'
          ? 'مفتاح GEMINI_API_KEY غير مضبوط في Vercel — تم تفعيل المحرك التعليمي الذكي المحلي.'
          : 'GEMINI_API_KEY is missing on Vercel — local smart engine activated.',
        data: buildSmartFallback({ topic, mode, lang, count, isPro })
      });
    }

    // 1. تنظيف المدخلات واستخراج محتوى الروابط إن وجد
    let extractedContext = '';
    const detectedUrl = extractFirstUrl(sourceUrl || topic);
    if (detectedUrl) {
      extractedContext = await scrapeEducationalContent(detectedUrl);
    }

    const cleanRawTopic = cleanKeyboardNoise(topic.replace(detectedUrl || '', '').trim()) ||
      (extractedContext ? extractTopicHint(extractedContext, lang) : (lang === 'ar' ? 'موضوع دراسي عام' : 'General Study Topic'));

    // 2. بناء التعليمات الصارمة للنموذج حسب الوضع والباقة
    const targetLines = isPro ? 20 : 10;
    const seed = Math.floor(Math.random() * 999999);
    const systemPrompt = buildPrompt({
      topic: cleanRawTopic,
      mode,
      lang,
      difficulty,
      count: Math.min(Math.max(Number(count) || 5, 3), 15),
      isPro,
      targetLines,
      extractedContext,
      seed
    });

    // 3. قائمة النماذج الاحتياطية لتفادي 503 / 429 عند الضغط العالي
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
        const timeout = setTimeout(() => controller.abort(), 16000);

        const response = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: controller.signal,
            body: JSON.stringify({
              contents: [{ parts: [{ text: systemPrompt }] }],
              generationConfig: {
                temperature: 0.85,
                topP: 0.95,
                maxOutputTokens: isPro ? 4096 : 2400,
                responseMimeType: 'application/json'
              }
            })
          }
        );

        clearTimeout(timeout);

        if (!response.ok) {
          const errText = await response.text();
          lastError = `${model} (${response.status}): ${errText.slice(0, 140)}`;
          continue;
        }

        const result = await response.json();
        const rawText = result?.candidates?.[0]?.content?.parts?.[0]?.text || '';
        const parsed = safeParseJson(rawText);

        if (parsed && validatePayload(parsed, mode)) {
          // ضمان اختصار العنوان ونظافته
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

    // 4. في حال ضغط جميع النماذج، نستخدم المحرك الاحتياطي المخصص للموضوع الفعلي
    return res.status(200).json({
      fallback: true,
      warning: lang === 'ar'
        ? `ضغط مؤقت على خوادم الذكاء الاصطناعي — تم توليد محتوى مخصص لموضوع "${summarizeTitle(cleanRawTopic, lang)}" مباشرة.`
        : `Temporary AI server load — generated custom content for "${summarizeTitle(cleanRawTopic, lang)}".`,
      debugError: lastError,
      data: buildSmartFallback({ topic: cleanRawTopic, mode, lang, count, isPro })
    });

  } catch (fatalError) {
    return res.status(200).json({
      fallback: true,
      warning: 'حدث خطأ غير متوقع، تم تفعيل التوليد الاحتياطي الذكي.',
      data: buildSmartFallback({ topic: 'رياضيات توجيهي الأردن', mode: 'exam', lang: 'ar', count: 5, isPro: false })
    });
  }
}

/* ==================== دوال مساعدة ==================== */

function extractFirstUrl(text) {
  if (!text) return '';
  const match = text.match(/https?:\/\/[^\s"'<>]+/i);
  return match ? match[0] : '';
}

function cleanKeyboardNoise(str) {
  if (!str) return '';
  // إزالة مقاطع مثل HLGM;S HG]V,S أو الرموز العشوائية غير المفيدة
  return str
    .replace(/\b[A-Za-z;,\[\]\/\\']{6,}\b/g, (token) => {
      // إذا كان كلمة إنجليزية حقيقية (حروف فقط) نبقيها، أما خلط الرموز ; , ] [ فنحذفه
      return /^[A-Za-z]+$/.test(token) ? token : '';
    })
    .replace(/\s+/g, ' ')
    .trim();
}

function summarizeTitle(raw, lang) {
  const cleaned = cleanKeyboardNoise(raw)
    .replace(/(شرح|اسئلة|أسئلة|فقرات|وحل|وابصر شو|كامل|مفصل|لوسمحت|أريد|اريد|اعطني)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return lang === 'ar' ? 'مراجعة دراسية مركزة' : 'Focused Study Review';
  const words = cleaned.split(' ').slice(0, 6);
  return words.join(' ');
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
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; MutqinEduBot/2.0)'
      }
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

function buildPrompt({ topic, mode, lang, difficulty, count, isPro, targetLines, extractedContext, seed }) {
  const isAr = lang === 'ar';
  const languageRule = isAr
    ? 'اكتب المحتوى باللغة العربية الفصحى التعليمية الواضحة (باستثناء المصطلحات أو الجمل الإنجليزية إذا كانت المادة لغة إنجليزية).'
    : 'Write all explanations and questions in clear academic English.';

  const mathRule = isAr
    ? 'قاعدة الرياضيات الصارمة: استخدم المتغيرات الإنجليزية x و y فقط في جميع المعادلات والدوال والمشتقات والتكاملات والفيزياء، ولا تستخدم س أو ص نهائياً.'
    : 'Strict Math Rule: Use x and y variables exclusively in all equations, functions, calculus, and physics formulas.';

  const linkFilterRule = extractedContext
    ? (isAr
      ? `تم استخراج النص التالي من رابط تعليمي:\n"""${extractedContext}"""\nتحذير صارم جداً: تجاهل تماماً أي معلومات إدارية أو تسويقية عن الصفحة أو الدورة (ممنوع السؤال عن اسم المعلم، عدد دروس الدورة، وصف الدورة، أو منصة جو أكاديمي/يوتيوب). ركّز 100% فقط على المادة العلمية والقواعد والتمارين التعليمية الفعلية.`
      : `Extracted page text:\n"""${extractedContext}"""\nSTRICT FILTER: Ignore all course metadata (teacher name, number of lessons, platform details). Focus 100% on actual academic concepts, rules, and problem-solving.`)
    : '';

  if (mode === 'tutor') {
    return `
You are "Mutqin AI", an elite Jordanian Tawjihi & school academic tutor.
Randomization Seed: ${seed} (Generate completely fresh examples and wording every time).
Topic: "${topic}"
Difficulty: ${difficulty}
Tier: ${isPro ? 'VIP PRO' : 'FREE'}
${languageRule}
${mathRule}
${linkFilterRule}

Return ONLY valid JSON with this exact schema:
{
  "cleanTitle": "عنوان رئيسي مختصر جداً من 2 إلى 5 كلمات يلخص الفكرة العامة للموضوع فقط",
  "summary": "ملخص تمهيدي مركز من سطرين يوضح أهمية الدرس",
  "sections": [
    {
      "heading": "عنوان المحور",
      "points": [
        "نقطة شرح مفصلة وواضحة مع مثال تطبيقي"
      ]
    }
  ],
  "workedExample": {
    "problem": "مسألة تطبيقية محلولة بالكامل باستخدام x و y إن كانت علمية",
    "steps": ["الخطوة 1", "الخطوة 2", "الخطوة 3"],
    "finalAnswer": "الإجابة النهائية"
  },
  "examTip": "نصيحة ذهبية لامتحانات التوجيهي والمدرسة حول هذا الدرس"
}

CRITICAL LENGTH REQUIREMENT:
The total number of explanation points across "sections" MUST be exactly ${targetLines} rich, distinct, non-repetitive educational lines/points (${isPro ? '20 detailed lines for VIP PRO' : '10 detailed lines for FREE'}).
`;
  }

  if (mode === 'error_hunt') {
    return `
You are "Mutqin AI", creating a diagnostic "Spot the Error" (اكتشف موضع الخطأ) challenge.
Randomization Seed: ${seed}
Topic: "${topic}"
Count: ${count}
${languageRule}
${mathRule}
${linkFilterRule}

CRITICAL DESIGN FOR "SPOT THE ERROR":
- Every question MUST display a specific statement, equation step, English sentence, Arabic grammatical sentence, or scientific formula containing ONE deliberate error inside "statement".
- Example (English): statement = "I used to went to my school every morning." -> options = ["الخطأ في كلمة: I", "الخطأ في كلمة: used", "الخطأ في كلمة: went (الصواب go)", "الخطأ في كلمة: my"]
- Example (Math): statement = "3x + 5 = 20  ==>  3x = 25  ==>  x = 25/3" -> options = ["الخطأ في الحد: 3x", "الخطأ في العدد: 25 (الصواب 15)", "الخطأ في الإشارة: +", "الخطأ في المتغير: x"]
- Randomize the position of the correct option (0, 1, 2, or 3) across questions!

Return ONLY valid JSON:
{
  "cleanTitle": "عنوان مختصر من 2 إلى 5 كلمات يلخص الموضوع",
  "questions": [
    {
      "statement": "العبارة أو الخطوة الرياضية أو الجملة التي تحتوي على خطأ واحد محدد",
      "question": "حدد الموضع الدقيق للخطأ في العبارة السابقة:",
      "options": ["الخيار الأول", "الخيار الثاني", "الخيار الثالث", "الخيار الرابع"],
      "correctIndex": 2,
      "correction": "الصواب الكامل للعبارة بعد التصحيح",
      "explanation": "شرح تعليمي واضح لسبب كون هذا الجزء خاطئاً وكيفية تصحيحه"
    }
  ]
}
`;
  }

  // الوضع الافتراضي: صانع الامتحانات (exam)
  return `
You are "Mutqin AI", an expert Jordanian Tawjihi & school exam generator.
Randomization Seed: ${seed}
Topic: "${topic}"
Difficulty: ${difficulty}
Count: ${count}
${languageRule}
${mathRule}
${linkFilterRule}

RULES:
1. Randomize the correct option index (0, 1, 2, or 3) across all questions. Never put all answers at index 0.
2. Questions must test real academic understanding, calculation, grammar, or scientific laws — NEVER trivial metadata.
3. Return ONLY valid JSON:
{
  "cleanTitle": "عنوان مختصر من 2 إلى 5 كلمات يلخص الفكرة الرئيسية للموضوع",
  "questions": [
    {
      "question": "نص السؤال التعليمي الدقيق",
      "options": ["الخيار أ", "الخيار ب", "الخيار ج", "الخيار د"],
      "correctIndex": 1,
      "explanation": "شرح خطوات الحل ولماذا هذه الإجابة صحيحة"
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
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start !== -1 && end !== -1 && end > start) {
      try {
        return JSON.parse(text.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

function validatePayload(data, mode) {
  if (!data || typeof data !== 'object') return false;
  if (mode === 'tutor') {
    return Array.isArray(data.sections) && data.sections.length > 0;
  }
  return Array.isArray(data.questions) && data.questions.length > 0;
}

/* ==================== مولّد احتياطي ذكي ومخصص حسب الموضوع ==================== */

function buildSmartFallback({ topic, mode, lang, count = 5, isPro = false }) {
  const cleanTitle = summarizeTitle(topic, lang);
  const lower = (topic || '').toLowerCase();
  const isPhysics = /فيزياء|physics|سرعة|تسارع|قوة|نيوتن|كهرباء|مقاومة|طاقة/.test(lower);
  const isEnglish = /انجليزي|إنجليزي|english|grammar|tense|used to|passive|reported/.test(lower);
  const isArabic = /عربي|نحو|إعراب|اعراب|بلاغة|صرف|قواعد/.test(lower);
  const n = Math.min(Math.max(Number(count) || 5, 3), 10);

  if (mode === 'tutor') {
    const targetLines = isPro ? 20 : 10;
    const basePoints = isPhysics
      ? [
          `في موضوع "${cleanTitle}" نبدأ بتحديد المعطيات والمجهول x بدقة مع توحيد وحدات القياس حسب النظام الدولي (SI).`,
          `عند دراسة الحركة أو المعادلات الفيزيائية نعبّر عن الإزاحة أو الزمن بالمتغير x والسرعة أو الدالة بالمتغير y.`,
          `القانون الأساسي يربط بين التغير في الكمية y بالنسبة للمتغير x، وهو ما يمثل الميل في الرسم البياني.`,
          `إذا كانت العلاقة خطية y = mx + b فإن الميل m يمثل المعدل الثابت للتغير الفيزيائي.`,
          `تحويل الوحدات خطوة حاسمة قبل التعويض في أي معادلة لتجنب الأخطاء الحسابية الشائعة.`,
          `الإشارة السالبة في الكميات المتجهة تدل على الاتجاه المعاكس للحركة المرجعية وليس نقصاناً عددياً فقط.`,
          `عند حل معادلة من الدرجة الأولى لإيجاد x نعزل الحدود الثابتة في طرف والمتغيرات في الطرف الآخر.`,
          `التحقق من منطقية الناتج النهائي ووحدة قياسه يضمن صحة خطوات الحل بنسبة عالية في الامتحان.`,
          `في مسائل المقذوفات أو القوى نحلل المتجهات إلى مركبة أفقية x ومركبة عمودية y.`,
          `المساحة تحت منحنى (السرعة - الزمن) تساوي الإزاحة الكلية المقطوعة خلال الفترة الزمنية.`
        ]
      : isEnglish
      ? [
          `In "${cleanTitle}", always identify the time marker first to choose the accurate verb tense.`,
          `After "used to", we always use the base form of the verb (infinitive) without -ed or -ing.`,
          `In Conditional Type 2, use Past Simple in the if-clause and (would + base verb) in the main clause.`,
          `Subject-verb agreement requires singular verbs with singular subjects even when prepositional phrases separate them.`,
          `In Passive Voice, the object becomes the subject followed by (verb to be + V3).`,
          `Relative pronouns like "which" refer to things, while "who" refers to people.`,
          `Reported speech shifts present tenses one step back into the past when the reporting verb is in the past.`,
          `Modals (can, could, should, must) are always followed by the bare infinitive form.`,
          `Countable plural nouns take "many" and "few", whereas uncountable nouns take "much" and "little".`,
          `Always double-check irregular past participles (V3) such as written, taken, gone, and seen.`
        ]
      : [
          `في درس "${cleanTitle}" نبدأ بفهم القاعدة الأساسية وتحديد المتغيرات x و y بوضوح قبل البدء بالحل.`,
          `ترتيب خطوات الحل خطوة بخطوة يمنع الأخطاء في الإشارات الجبرية (+ و -) أثناء النقل بين طرفي المعادلة.`,
          `عند حل معادلة خطية مثل ax + b = c نطرح b من الطرفين أولاً ثم نقسم على معامل x.`,
          `في الاقترانات y = f(x)، كل قيمة للمدخل x ترتبط بصورة وحيدة y في المدى.`,
          `مشتقة الحد الجبري a·x^n تساوي a·n·x^(n-1)، بينما مشتقة الثابت تساوي صفراً دائماً.`,
          `التكامل غير المحدود هو العملية العكسية للاشتقاق ولا ننسى إضافة ثابت التكامل C.`,
          `عند التحليل إلى العوامل نبحث أولاً عن العامل المشترك الأكبر بين جميع الحدود.`,
          `في حل الأنظمة الخطية بمتغيرين x و y يمكن استخدام طريقة الحذف أو التعويض حسب معاملات المعادلة.`,
          `التعويض المباشر بقيمة x الناتجة في المعادلة الأصلية يؤكد صحة الحل فوراً.`,
          `تنظيم الورقة الامتحانية وكتابة القانون العام قبل التعويض يضمن لك علامات الخطوات كاملة.`
        ];

    const expanded = [];
    for (let i = 0; i < targetLines; i++) {
      const item = basePoints[i % basePoints.length];
      expanded.push(i < basePoints.length ? item : `تطبيق إضافي (${i + 1}): ${item}`);
    }

    return {
      cleanTitle,
      summary: `شرح شامل ومنظم حول "${cleanTitle}" مصمم لترسيخ الفهم خطوة بخطوة مع أمثلة تطبيقية.`,
      sections: [
        {
          heading: `المحور الأول: القواعد والمفاهيم الأساسية في ${cleanTitle}`,
          points: expanded.slice(0, Math.ceil(expanded.length / 2))
        },
        {
          heading: `المحور الثاني: التطبيقات العملية وأسرار الحل السريع`,
          points: expanded.slice(Math.ceil(expanded.length / 2))
        }
      ],
      workedExample: {
        problem: isEnglish
          ? 'Correct the sentence: She used to lived in Amman before 2020.'
          : 'أوجد قيمة x التي تحقق المعادلة: 4x - 6 = 18',
        steps: isEnglish
          ? ['نلاحظ وجود التركيب (used to)', 'القاعدة تتطلب فعل مجرد (infinitive) بعد used to', 'نحوّل lived إلى live']
          : ['نضيف 6 إلى طرفي المعادلة: 4x = 18 + 6', 'نبسط الطرف الأيسر: 4x = 24', 'نقسم الطرفين على 4: x = 6'],
        finalAnswer: isEnglish ? 'She used to live in Amman before 2020.' : 'x = 6'
      },
      examTip: 'اقرأ المطلوب حتى نهاية السؤال وتأكد من الإشارات والوحدات قبل اعتماد الإجابة النهائية.'
    };
  }

  if (mode === 'error_hunt') {
    const bank = isEnglish
      ? [
          {
            statement: 'I used to went to my school on foot when I was young.',
            question: 'حدد الموضع الدقيق للخطأ في الجملة الإنجليزية السابقة:',
            options: ['الخطأ في الضمير: I', 'الخطأ في الفعل: used', 'الخطأ في الفعل: went (الصواب go)', 'الخطأ في حرف الجر: on'],
            correctIndex: 2,
            correction: 'I used to go to my school on foot when I was young.',
            explanation: 'بعد التركيب (used to) يأتي الفعل دائماً في حالة المصدر المجرد (go) وليس الماضي (went).'
          },
          {
            statement: 'If she studied harder, she will pass the Tawjihi exam easily.',
            question: 'حدد الموضع الدقيق للخطأ في الجملة الشرطية السابقة:',
            options: ['الخطأ في أداة الشرط: If', 'الخطأ في الفعل: studied', 'الخطأ في الأداة: will (الصواب would)', 'الخطأ في الظرف: easily'],
            correctIndex: 2,
            correction: 'If she studied harder, she would pass the Tawjihi exam easily.',
            explanation: 'في الجملة الشرطية من النوع الثاني (Type 2) يكون فعل الشرط ماضياً بسيطاً وجواب الشرط (would + فعل مجرد).'
          },
          {
            statement: 'The results of the scientific experiment was announced yesterday.',
            question: 'حدد الموضع الدقيق للخطأ في الجملة السابقة:',
            options: ['الخطأ في الاسم: results', 'الخطأ في الفعل المساعد: was (الصواب were)', 'الخطأ في الصفة: scientific', 'الخطأ في الظرف: yesterday'],
            correctIndex: 1,
            correction: 'The results of the scientific experiment were announced yesterday.',
            explanation: 'الفاعل الحقيقي هو الجمع (The results) لذلك يجب استخدام الفعل المساعد للجمع (were) وليس (was).'
          }
        ]
      : isArabic
      ? [
          {
            statement: 'إنَّ الطالبانِ مجتهدانِ في دراستهما.',
            question: 'حدد الموضع الدقيق للخطأ النحوي في الجملة السابقة:',
            options: ['الخطأ في الحرف الناسخ: إنَّ', 'الخطأ في كلمة: الطالبانِ (الصواب الطالبَيْنِ)', 'الخطأ في الخبر: مجتهدانِ', 'الخطأ في الجار والمجرور: في دراستهما'],
            correctIndex: 1,
            correction: 'إنَّ الطالبَيْنِ مجتهدانِ في دراستهما.',
            explanation: 'اسم (إنَّ) يكون منصوباً، وعلامة نصب المثنى هي الياء (الطالبَيْنِ) وليس الألف.'
          },
          {
            statement: 'لم يكتبُ الطالبُ الواجبَ المدرسيَّ أمسِ.',
            question: 'حدد الموضع الدقيق للخطأ الإعرابي في الجملة السابقة:',
            options: ['الخطأ في أداة الجزم: لم', 'الخطأ في حركة الفعل: يكتبُ (الصواب يكتبْ بالسكون)', 'الخطأ في الفاعل: الطالبُ', 'الخطأ في المفعول به: الواجبَ'],
            correctIndex: 1,
            correction: 'لم يكتبْ الطالبُ الواجبَ المدرسيَّ أمسِ.',
            explanation: '(لم) أداة جزم تجزم الفعل المضارع الصحيح الآخر بالسكون (يكتبْ) وليس الضمة.'
          },
          {
            statement: 'كان الجوُّ باردٌ في مدينة عمّان صباحاً.',
            question: 'حدد الموضع الدقيق للخطأ في الجملة السابقة:',
            options: ['الخطأ في الفعل الناقص: كان', 'الخطأ في اسم كان: الجوُّ', 'الخطأ في خبر كان: باردٌ (الصواب بارداً)', 'الخطأ في الظرف: صباحاً'],
            correctIndex: 2,
            correction: 'كان الجوُّ بارداً في مدينة عمّان صباحاً.',
            explanation: '(كان) ترفع الاسم وتنصب الخبر، لذا الصواب أن يكون الخبر منصوباً (بارداً).'
          }
        ]
      : [
          {
            statement: '3x + 5 = 20   ==>   3x = 25   ==>   x = 25/3',
            question: 'حدد الموضع الدقيق للخطأ في خطوات حل المعادلة السابقة:',
            options: ['الخطأ في الحد: 3x', 'الخطأ في العدد: 25 (الصواب 15)', 'الخطأ في معامل x: العدد 3', 'الخطأ في إشارة المساواة'],
            correctIndex: 1,
            correction: '3x + 5 = 20   ==>   3x = 15   ==>   x = 5',
            explanation: 'عند نقل +5 إلى الطرف الآخر نطرح 5 من 20 فنحصل على 15 وليس 25.'
          },
          {
            statement: 'إذا كان y = 4x^3 - 7 فإن المشتقة الأولى هي: y\' = 12x^3 - 7',
            question: 'حدد الموضع الدقيق للخطأ في نتيجة الاشتقاق السابقة:',
            options: ['الخطأ في المعامل: 12', 'الخطأ في الأس: x^3 (الصواب x^2)', 'الخطأ في المتغير: y', 'الخطأ في إشارة الطرح'],
            correctIndex: 1,
            correction: 'y\' = 12x^2',
            explanation: 'عند اشتقاق x^3 نطرح 1 من الأس فيصبح x^2، كما أن مشتقة الثابت -7 تساوي صفراً.'
          },
          {
            statement: '2(x - 4) = 10   ==>   2x - 4 = 10   ==>   x = 7',
            question: 'حدد الموضع الدقيق للخطأ في فك القوس السابق:',
            options: ['الخطأ في الحد: 2x', 'الخطأ في الحد: -4 (الصواب -8)', 'الخطأ في الطرف الأيمن: 10', 'الخطأ في المتغير: x'],
            correctIndex: 1,
            correction: '2(x - 4) = 10   ==>   2x - 8 = 10   ==>   x = 9',
            explanation: 'يجب توزيع الضرب على جميع حدود القوس: 2 × (-4) = -8 وليس -4.'
          }
        ];

    const questions = [];
    for (let i = 0; i < n; i++) {
      questions.push(bank[i % bank.length]);
    }
    return { cleanTitle, questions };
  }

  // وضع الامتحان (exam)
  const examBank = isPhysics
    ? [
        {
          question: `في موضوع (${cleanTitle}): إذا تحرك جسم وفق العلاقة x = 4t + 6 حيث x بالإزاحة (متر) و t بالزمن (ثانية)، فما قيمة x عندما t = 5 ثوانٍ؟`,
          options: ['x = 20 m', 'x = 26 m', 'x = 15 m', 'x = 30 m'],
          correctIndex: 1,
          explanation: 'بالتعويض المباشر: x = 4(5) + 6 = 20 + 6 = 26 متر.'
        },
        {
          question: `إذا أثرت قوة محصلة مقدارها 30 N على جسم كتلته 6 kg، فما مقدار تسارعه x؟`,
          options: ['x = 180 m/s²', 'x = 24 m/s²', 'x = 5 m/s²', 'x = 36 m/s²'],
          correctIndex: 2,
          explanation: 'حسب قانون نيوتن الثاني F = m · x، إذن x = 30 / 6 = 5 m/s².'
        },
        {
          question: `إذا كانت العلاقة بين الجهد y والتيار x في موصل أومي هي y = 8x، فما قيمة المقاومة الكهربائية؟`,
          options: ['4 Ω', '16 Ω', '2 Ω', '8 Ω'],
          correctIndex: 3,
          explanation: 'حسب قانون أوم V = R · I، معامل x يمثل المقاومة R = 8 Ω.'
        }
      ]
    : isEnglish
    ? [
        {
          question: `Choose the correct verb form (${cleanTitle}): Rami _____ to play football every Friday when he was a child.`,
          options: ['use', 'used', 'using', 'uses'],
          correctIndex: 1,
          explanation: 'للتعبير عن عادة في الماضي نستخدم التركيب الصحيح (used to + infinitive).'
        },
        {
          question: `Choose the correct completion: By the time we arrived at the station, the train _____.`,
          options: ['leaves', 'has left', 'had left', 'will leave'],
          correctIndex: 2,
          explanation: 'الحدث الأقدم في الماضي (مغادرة القطار قبل الوصول) يُصاغ في الماضي التام (had + V3).'
        },
        {
          question: `Identify the correct passive form: Scientists discover new treatments every year.`,
          options: [
            'New treatments are discovered every year.',
            'New treatments were discovered every year.',
            'New treatments is discovered every year.',
            'New treatments discovered every year.'
          ],
          correctIndex: 0,
          explanation: 'الجملة في المضارع البسيط والفاعل جمع (New treatments)، لذا نستخدم (are + V3).'
        }
      ]
    : [
        {
          question: `في موضوع (${cleanTitle}): أوجد قيمة x التي تحقق المعادلة الخطية: 5x - 9 = 26`,
          options: ['x = 5', 'x = 7', 'x = 35', 'x = 3.4'],
          correctIndex: 1,
          explanation: 'ننقل -9 للطرف الآخر: 5x = 26 + 9 = 35، ثم نقسم على 5 فنحصل على x = 7.'
        },
        {
          question: `إذا كان الاقتران y = 3x² - 4x + 1، فما قيمة المشتقة الأولى dy/dx عند x = 2؟`,
          options: ['12', '4', '8', '10'],
          correctIndex: 2,
          explanation: 'المشتقة هي dy/dx = 6x - 4، وعند التعويض بـ x = 2 يكون الناتج 6(2) - 4 = 8.'
        },
        {
          question: `إذا كان y = 2x + 3 وكانت قيمة y = 15، فما قيمة المتغير x؟`,
          options: ['x = 9', 'x = 6', 'x = 12', 'x = 4'],
          correctIndex: 1,
          explanation: 'نعوض y = 15 في المعادلة: 15 = 2x + 3، بطرح 3 نحصل على 2x = 12، إذن x = 6.'
        }
      ];

  const questions = [];
  for (let i = 0; i < n; i++) {
    questions.push(examBank[i % examBank.length]);
  }
  return { cleanTitle, questions };
}
