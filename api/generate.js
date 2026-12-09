export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: "مفتاح GEMINI_API_KEY غير مضبوط في إعدادات Vercel." });
  }

  try {
    const body = typeof req.body === "string" ? JSON.parse(req.body) : (req.body || {});
    const tool = ["tutor", "exam", "error", "planner"].includes(body.tool) ? body.tool : "tutor";
    const isPro = Boolean(body.isPro);
    const lang = body.lang === "en" ? "en" : "ar";
    const topic = String(body.topic || "").trim().slice(0, isPro ? 5000 : 1000);
    const nonce = String(body.nonce || Date.now());

    if (!topic) {
      return res.status(400).json({ error: "يرجى إدخال الموضوع أو النص الدراسي." });
    }

    const maxQuestionsAllowed = isPro ? 40 : 10;
    const questionCount = Math.max(1, Math.min(maxQuestionsAllowed, parseInt(body.questionCount, 10) || 10));

    const maxErrorsAllowed = isPro ? 20 : 5;
    const errorCount = Math.max(1, Math.min(maxErrorsAllowed, parseInt(body.errorCount, 10) || maxErrorsAllowed));

    const days = Math.max(1, Math.min(30, parseInt(body.days, 10) || 7));
    const hours = Math.max(1, Math.min(12, parseInt(body.hours, 10) || 3));

    const langRule = lang === "en"
      ? "Write clearly in English."
      : "اكتب باللغة العربية الواضحة والدقيقة، واستخدم رموز ومعادلات رياضية واضحة ومباشرة (مثل: 2x + 5 = 15 أو س² - 4 = 0). ممنوع منعاً باتاً كتابة عبارات عامة أو فارغة مثل (موضع شك) أو (نسخة #) أو كلام إنشائي بلا فائدة.";

    let formatSpec = "";
    if (tool === "tutor") {
      formatSpec = `
Return ONLY valid JSON:
{
  "summary": "ملخص مباشر ومفيد للموضوع",
  "sections": [
    { "title": "عنوان محور محدد", "points": ["شرح مباشر أو معادلة محلولة خطوة بخطوة"] }
  ]
}
Write 3 concrete sections with real examples/equations/facts directly on the topic. Seed: ${nonce}`;
    } else if (tool === "exam") {
      formatSpec = `
Return ONLY valid JSON:
{
  "questions": [
    {
      "q": "سؤال حقيقي ومباشر يتضمن معادلة أو مسألة أو معلومة دقيقة حسب طلب المستخدم",
      "options": ["خيار 1", "خيار 2", "خيار 3", "خيار 4"],
      "answerIndex": 0,
      "explanation": "شرح الحل خطوة بخطوة"
    }
  ]
}
Create EXACTLY ${questionCount} distinct, real, useful exam questions matching the user's exact request (if math/equations, write real equations to solve; if Jordan Tawjihi, match Tawjihi level). Seed: ${nonce}`;
    } else if (tool === "error") {
      formatSpec = `
Return ONLY valid JSON:
{
  "challenges": [
    {
      "title": "عنوان مسألة أو عبارة محددة",
      "prompt": "اختر الخطوة أو العبارة التي فيها خطأ حقيقي:",
      "steps": ["خطوة/عبارة 1", "خطوة/عبارة 2", "خطوة/عبارة 3"],
      "wrongIndex": 1,
      "fix": "توضيح الخطأ الحقيقي وكيفية حله بشكل صحيح"
    }
  ]
}
Create EXACTLY ${errorCount} real error-spotting challenges with concrete steps/equations/statements (never vague placeholders). Seed: ${nonce}`;
    } else {
      formatSpec = `
Return ONLY valid JSON:
{
  "overview": "خطة عملية ومباشرة",
  "plan": [
    { "day": "اليوم 1", "session1": "مهام دراسية محددة", "session2": "حل مسائل/أسئلة محددة", "review": "مراجعة مركزة" }
  ]
}
Create a ${days}-day plan at ${hours} hours/day tailored to the topic. Seed: ${nonce}`;
    }

    const prompt = `${langRule}
أنت معلّم ومصمم امتحانات خبير. نفّذ طلب المستخدم بدقة عالية وبفائدة تعليمية حقيقية:
الطلب: """${topic}"""
${formatSpec}`;

    const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`;
    const resp = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0.7,
          responseMimeType: "application/json"
        }
      })
    });

    if (!resp.ok) {
      const errBody = await resp.text();
      return res.status(502).json({ error: `خطأ من خدمة Gemini (${resp.status}): ${errBody.slice(0, 220)}` });
    }

    const data = await resp.json();
    const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
    const clean = raw.replace(/^```json\s*/i, "").replace(/^```\s*/i, "").replace(/\s*```$/i, "").trim();

    let parsed;
    try {
      parsed = JSON.parse(clean);
    } catch (e) {
      return res.status(500).json({ error: "تعذر تنسيق رد الذكاء الاصطناعي كـ JSON." });
    }

    return res.status(200).json({
      tool,
      data: parsed,
      enforcedLimits: { isPro, questionCount, errorCount, maxQuestionsAllowed }
    });
  } catch (err) {
    return res.status(500).json({ error: err.message || "خطأ داخلي في الخادم" });
  }
}
