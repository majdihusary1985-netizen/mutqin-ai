export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: "GEMINI_API_KEY is not configured in Vercel Environment Variables." });
  }

  try {
    const body = typeof req.body === "string" ? JSON.parse(req.body) : (req.body || {});
    const tool = ["tutor", "exam", "error", "planner"].includes(body.tool) ? body.tool : "tutor";
    const isPro = Boolean(body.isPro);
    const lang = body.lang === "en" ? "en" : "ar";
    const topic = String(body.topic || "").trim().slice(0, isPro ? 5000 : 600);
    const nonce = String(body.nonce || Date.now());

    if (!topic) {
      return res.status(400).json({ error: "Topic or study content is required." });
    }

    const maxQuestionsAllowed = isPro ? 40 : 10;
    const rawQ = parseInt(body.questionCount, 10) || 10;
    const questionCount = Math.max(1, Math.min(maxQuestionsAllowed, rawQ));

    const maxErrorsAllowed = isPro ? 20 : 5;
    const rawErr = parseInt(body.errorCount, 10) || maxErrorsAllowed;
    const errorCount = Math.max(1, Math.min(maxErrorsAllowed, rawErr));

    const days = Math.max(1, Math.min(30, parseInt(body.days, 10) || 7));
    const hours = Math.max(1, Math.min(12, parseInt(body.hours, 10) || 3));

    const langInstruction = lang === "en"
      ? "Write all output strictly in clear English."
      : "اكتب جميع المخرجات باللغة العربية الفصحى الواضحة والدقيقة أكاديمياً.";

    let schemaInstruction = "";
    if (tool === "tutor") {
      schemaInstruction = `
Return ONLY valid JSON (no markdown fences) with this exact structure:
{
  "summary": "Brief tailored overview of the topic",
  "sections": [
    { "title": "Section heading", "points": ["Clear explanation point 1", "Clear explanation point 2"] }
  ]
}
Create 3 to 4 rich, accurate, non-generic sections tailored to the exact subject/grade/content. Variation seed: ${nonce}.`;
    } else if (tool === "exam") {
      schemaInstruction = `
Return ONLY valid JSON (no markdown fences) with this exact structure:
{
  "questions": [
    {
      "q": "Question text",
      "options": ["Option A", "Option B", "Option C", "Option D"],
      "answerIndex": 0,
      "explanation": "Why this option is right"
    }
  ]
}
Generate EXACTLY ${questionCount} brand-new, varied, curriculum-accurate multiple-choice questions directly about the user's subject/grade/content. Do NOT use generic filler templates. answerIndex must be 0, 1, 2, or 3. Variation seed: ${nonce}.`;
    } else if (tool === "error") {
      schemaInstruction = `
Return ONLY valid JSON (no markdown fences) with this exact structure:
{
  "challenges": [
    {
      "title": "Challenge title",
      "prompt": "Instruction for the student",
      "steps": ["Step or statement 1", "Step or statement 2", "Step or statement 3"],
      "wrongIndex": 1,
      "fix": "Clear explanation of the mistake and the exact correction"
    }
  ]
}
Generate EXACTLY ${errorCount} brand-new, realistic error-spotting challenges directly matching the user's subject/grade/content. wrongIndex must be 0, 1, or 2. Variation seed: ${nonce}.`;
    } else if (tool === "planner") {
      schemaInstruction = `
Return ONLY valid JSON (no markdown fences) with this exact structure:
{
  "overview": "Study strategy summary",
  "plan": [
    { "day": "Day 1", "session1": "Study & summary focus", "session2": "Practice & questions", "review": "Active recall review" }
  ]
}
Create a complete ${days}-day study plan at ${hours} hours/day tailored to the user's subject/grade/content. Variation seed: ${nonce}.`;
    }

    const prompt = `${langInstruction}
You are Mutqin AI, an expert academic tutor and exam designer.
User Input / Subject / Notes:
"""
${topic}
"""
${schemaInstruction}`;

    const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`;

    const geminiResp = await fetch(geminiUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0.85,
          responseMimeType: "application/json"
        }
      })
    });

    if (!geminiResp.ok) {
      const errText = await geminiResp.text();
      return res.status(502).json({ error: "Gemini API error", details: errText.slice(0, 400) });
    }

    const geminiData = await geminiResp.json();
    const rawText =
      geminiData?.candidates?.[0]?.content?.parts?.[0]?.text || "";

    const cleanedJsonText = rawText
      .replace(/^```json\s*/i, "")
      .replace(/^```\s*/i, "")
      .replace(/\s*```$/i, "")
      .trim();

    let parsed;
    try {
      parsed = JSON.parse(cleanedJsonText);
    } catch (e) {
      return res.status(500).json({ error: "Failed to parse structured AI output.", raw: cleanedJsonText.slice(0, 500) });
    }

    return res.status(200).json({
      tool,
      data: parsed,
      enforcedLimits: {
        isPro,
        questionCount,
        errorCount,
        maxQuestionsAllowed
      }
    });
  } catch (err) {
    return res.status(500).json({ error: "Internal server error", message: err.message });
  }
}
