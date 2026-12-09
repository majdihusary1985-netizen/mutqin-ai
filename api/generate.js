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
    const {
      tool = "tutor",
      lang = "ar",
      prompt = "",
      topic = "",
      questionCount = 10,
      errorCount = 5,
      studyDays = 7,
      dailyHours = 3
    } = body;

    const cleanInput = String(prompt || topic || "").trim();
    if (!cleanInput) {
      return res.status(400).json({ error: "Empty study input." });
    }

    const modelsToTry = [
      "models/gemini-3.5-flash-lite",
      "models/gemini-2.5-flash-lite",
      "models/gemini-2.0-flash"
    ];

    const systemRules = [
      "You are Mutqin AI, an accurate educational assistant for students including Jordanian Tawjihi and multiple subjects (Math, English, Arabic, Science, etc.).",
      `STRICT LANGUAGE RULE: Output ALL text strictly in ${lang === "en" ? "English" : "Arabic"}. Never mix Arabic and English UI/explanation sentences unless teaching English vocabulary/grammar inside an English lesson.`,
      "STRICT MATH SYMBOL RULE: Always use 'x' and 'y' as algebraic variables in equations, derivatives, and math explanations—even when writing in Arabic. Never use 'س' or 'ص'.",
      "RANDOMIZATION RULE: In MCQ exams, vary which option index (0..3) is correct across questions. In error-detection challenges, vary which step index is wrong across items.",
      "LINK & TOPIC PARSING RULE: If a URL or slug is present (such as English, math, grammar, tenses, or grade names), extract the subject and topic keywords and generate subject-accurate content rather than generic filler.",
      "Return ONLY valid JSON matching the requested schema, with no markdown fences."
    ].join("\n");

    let userInstruction = "";
    if (tool === "exam") {
      const count = Math.max(1, Math.min(40, Number(questionCount) || 10));
      userInstruction = `Create ${count} multiple-choice exam questions for: "${cleanInput}".
Return JSON: {"questions":[{"q":"...","options":["...","...","...","..."],"answerIndex":0,"explanation":"..."}]}`;
    } else if (tool === "error") {
      const count = Math.max(1, Math.min(20, Number(errorCount) || 5));
      userInstruction = `Create ${count} step-by-step error-detection challenges for: "${cleanInput}".
Return JSON: {"challenges":[{"title":"...","prompt":"...","steps":["Step 1...","Step 2...","Step 3..."],"wrongIndex":1,"fix":"..."}]}`;
    } else if (tool === "planner") {
      const days = Math.max(1, Math.min(30, Number(studyDays) || 7));
      const hours = Math.max(1, Math.min(12, Number(dailyHours) || 3));
      userInstruction = `Create a ${days}-day study plan at ${hours} hours/day for: "${cleanInput}".
Return JSON: {"overview":"...","plan":[{"day":"...","session1":"...","session2":"...","review":"..."}]}`;
    } else {
      userInstruction = `Act as a detailed, thorough private tutor for: "${cleanInput}". Provide clear step-by-step explanations, rules, and concrete worked examples (using x and y for math).
Return JSON: {"summary":"...","sections":[{"title":"...","points":["...","..."]}]}`;
    }

    let lastErrorText = "";

    for (const modelName of modelsToTry) {
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/${encodeURIComponent(modelName).replace(/%2F/g, "/")}:generateContent?key=${encodeURIComponent(apiKey)}`;

      const geminiRes = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemRules }] },
          contents: [{ role: "user", parts: [{ text: userInstruction }] }],
          generationConfig: {
            temperature: 0.7,
            responseMimeType: "application/json"
          }
        })
      });

      const rawText = await geminiRes.text();
      if (!geminiRes.ok) {
        lastErrorText = `Gemini (${geminiRes.status}) [${modelName}]: ${rawText}`;
        if (geminiRes.status === 404 || geminiRes.status === 400) {
          continue;
        }
        return res.status(geminiRes.status).json({ error: lastErrorText });
      }

      let parsedOuter;
      try {
        parsedOuter = JSON.parse(rawText);
      } catch (e) {
        lastErrorText = "Invalid JSON wrapper from Gemini.";
        continue;
      }

      const candidateText = parsedOuter?.candidates?.[0]?.content?.parts?.[0]?.text || "";
      const cleanedJson = candidateText
        .replace(/^```json\s*/i, "")
        .replace(/^```\s*/i, "")
        .replace(/\s*```$/i, "")
        .trim();

      try {
        const data = JSON.parse(cleanedJson);
        return res.status(200).json({ data, modelUsed: modelName });
      } catch (e) {
        lastErrorText = "Gemini returned non-JSON content.";
        continue;
      }
    }

    return res.status(502).json({ error: lastErrorText || "All Gemini models failed." });
  } catch (err) {
    return res.status(500).json({ error: err?.message || "Server error in generate handler." });
  }
}
