function extractYouTubeId(text) {
  const match = String(text || "").match(
    /(?:youtube\.com\/(?:watch\?v=|embed\/|shorts\/|live\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/
  );
  return match ? match[1] : null;
}

function extractAllUrls(text) {
  const matches = String(text || "").match(/https?:\/\/[^\s<>"']+/gi) || [];
  return [...new Set(matches)].slice(0, 3);
}

function decodeEntities(str) {
  return String(str || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ");
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchYouTubeContext(videoId) {
  const result = { title: "", transcript: "" };
  try {
    const watchRes = await fetchWithTimeout(`https://www.youtube.com/watch?v=${videoId}`, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        "Accept-Language": "ar,en-US;q=0.9,en;q=0.8"
      }
    });
    if (!watchRes.ok) return result;
    const html = await watchRes.text();

    const titleMatch = html.match(/<title>([\s\S]*?)<\/title>/i);
    if (titleMatch) {
      result.title = decodeEntities(titleMatch[1]).replace(/\s*-\s*YouTube\s*$/i, "").trim();
    }

    const captionMatch = html.match(/"captionTracks":(\[.*?\])/);
    if (!captionMatch) return result;

    const tracks = JSON.parse(captionMatch[1]);
    if (!Array.isArray(tracks) || tracks.length === 0) return result;

    const preferred =
      tracks.find((t) => String(t.languageCode || "").startsWith("ar")) ||
      tracks.find((t) => String(t.languageCode || "").startsWith("en")) ||
      tracks[0];

    if (!preferred?.baseUrl) return result;

    const transcriptUrl = preferred.baseUrl.replace(/\\u0026/g, "&");
    const xmlRes = await fetchWithTimeout(transcriptUrl);
    if (!xmlRes.ok) return result;
    const xml = await xmlRes.text();

    const textMatches = [...xml.matchAll(/<text[^>]*>([\s\S]*?)<\/text>/g)];
    result.transcript = textMatches
      .map((m) => decodeEntities(m[1]).replace(/\s+/g, " ").trim())
      .filter(Boolean)
      .join(" ")
      .slice(0, 12000);

    return result;
  } catch (e) {
    return result;
  }
}

async function fetchWebPageSummary(url) {
  try {
    const parsed = new URL(url);
    if (!["http:", "https:"].includes(parsed.protocol)) return "";

    const res = await fetchWithTimeout(url, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        "Accept-Language": "ar,en-US;q=0.9,en;q=0.8"
      }
    });
    if (!res.ok) return "";

    const contentType = res.headers.get("content-type") || "";
    if (!contentType.includes("text/html") && !contentType.includes("text/plain")) {
      return "";
    }

    const rawHtml = await res.text();
    const withoutNoise = rawHtml
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<nav[\s\S]*?<\/nav>/gi, " ")
      .replace(/<footer[\s\S]*?<\/footer>/gi, " ")
      .replace(/<[^>]+>/g, " ");

    const cleaned = decodeEntities(withoutNoise).replace(/\s+/g, " ").trim();
    return cleaned.slice(0, 9000);
  } catch (e) {
    return "";
  }
}

async function enrichInputWithLinks(inputText) {
  const urls = extractAllUrls(inputText);
  if (urls.length === 0) return { enriched: inputText, linkNotes: [] };

  const linkNotes = [];
  const extractedChunks = [];

  for (const url of urls) {
    const ytId = extractYouTubeId(url);
    if (ytId) {
      const yt = await fetchYouTubeContext(ytId);
      if (yt.transcript && yt.transcript.length > 40) {
        extractedChunks.push(`[YouTube Video (${yt.title || ytId}) Transcript]:\n${yt.transcript}`);
        linkNotes.push(`YouTube transcript extracted (${yt.title || ytId})`);
      } else if (yt.title) {
        extractedChunks.push(`[YouTube Video Title]: ${yt.title} (${url})`);
        linkNotes.push(`YouTube title extracted (${yt.title}); no captions available`);
      } else {
        linkNotes.push(`YouTube link detected (${url}); transcript unavailable`);
      }
    } else {
      const pageText = await fetchWebPageSummary(url);
      if (pageText && pageText.length > 80) {
        extractedChunks.push(`[Web Page Content (${url})]:\n${pageText}`);
        linkNotes.push(`Web content extracted from ${url}`);
      } else {
        linkNotes.push(`Link detected (${url}); restricted or non-text page`);
      }
    }
  }

  const enriched =
    extractedChunks.length > 0
      ? `${inputText}\n\n${extractedChunks.join("\n\n")}`
      : inputText;

  return { enriched, linkNotes };
}

function normalizeModelOutput(tool, data) {
  if (!data || typeof data !== "object") return null;

  if (tool === "exam" && Array.isArray(data.questions)) {
    return {
      questions: data.questions
        .filter((q) => q && q.q && Array.isArray(q.options) && q.options.length >= 2)
        .map((q) => {
          const opts = q.options.slice(0, 4).map((o) => String(o));
          while (opts.length < 4) opts.push("—");
          const ans =
            Number.isInteger(q.answerIndex) && q.answerIndex >= 0 && q.answerIndex < opts.length
              ? q.answerIndex
              : 0;
          return {
            q: String(q.q),
            options: opts,
            answerIndex: ans,
            explanation: String(q.explanation || "")
          };
        })
    };
  }

  if (tool === "error" && Array.isArray(data.challenges)) {
    return {
      challenges: data.challenges
        .filter((c) => c && Array.isArray(c.steps) && c.steps.length >= 2)
        .map((c, idx) => {
          const steps = c.steps.map((s) => String(s));
          const wrongIdx =
            Number.isInteger(c.wrongIndex) && c.wrongIndex >= 0 && c.wrongIndex < steps.length
              ? c.wrongIndex
              : idx % steps.length;
          return {
            title: String(c.title || `Challenge ${idx + 1}`),
            prompt: String(c.prompt || ""),
            steps,
            wrongIndex: wrongIdx,
            fix: String(c.fix || "")
          };
        })
    };
  }

  if (tool === "planner" && Array.isArray(data.plan)) {
    return {
      overview: String(data.overview || ""),
      plan: data.plan.map((row, idx) => ({
        day: String(row.day || `${idx + 1}`),
        session1: String(row.session1 || ""),
        session2: String(row.session2 || ""),
        review: String(row.review || "")
      }))
    };
  }

  if (tool === "tutor" && (data.summary || Array.isArray(data.sections))) {
    return {
      summary: String(data.summary || ""),
      sections: Array.isArray(data.sections)
        ? data.sections.map((s) => ({
            title: String(s.title || ""),
            points: Array.isArray(s.points) ? s.points.map((p) => String(p)) : []
          }))
        : []
    };
  }

  return null;
}

export default async function handler(req, res) {
  if (req.method === "GET") {
    return res.status(200).json({
      service: "Mutqin AI Generate API",
      status: "ready",
      hasApiKey: Boolean(process.env.GEMINI_API_KEY)
    });
  }

  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res
      .status(500)
      .json({ error: "GEMINI_API_KEY is not configured in Vercel Environment Variables." });
  }

  try {
    const body = typeof req.body === "string" ? JSON.parse(req.body) : req.body || {};
    const {
      tool = "tutor",
      lang = "ar",
      prompt = "",
      topic = "",
      difficulty = "medium",
      curriculum = "Jordanian Tawjihi & General",
      questionCount = 10,
      errorCount = 5,
      studyDays = 7,
      dailyHours = 3
    } = body;

    const baseInput = String(prompt || topic || "").trim();
    if (!baseInput) {
      return res.status(400).json({ error: "Empty study input." });
    }

    const { enriched: cleanInput, linkNotes } = await enrichInputWithLinks(baseInput);

    const modelsToTry = [
      "models/gemini-3.5-flash-lite",
      "models/gemini-2.5-flash-lite",
      "models/gemini-2.0-flash"
    ];

    const systemRules = [
      `You are Mutqin AI, a high-accuracy educational platform supporting ${curriculum}, multiple subjects (Math, English, Arabic, Physics, Chemistry, Biology, CS, etc.), and difficulty level: ${difficulty}.`,
      `STRICT LANGUAGE RULE: Output ALL text strictly in ${lang === "en" ? "English" : "Arabic"}.`,
      "STRICT MATH SYMBOL RULE: Always use 'x' and 'y' as algebraic variables in equations, derivatives, integrals, and math explanations—even when writing in Arabic. Never use 'س' or 'ص'.",
      "RANDOMIZATION RULE: In MCQ exams, vary which option index (0..3) is correct across questions. In error-detection challenges, vary which step index is wrong across items.",
      "GROUNDING RULE: Base questions, explanations, and challenges on the provided material, extracted transcript, or web page content. If only a link or short topic is provided without full text, generate accurate educational content tailored to that specific subject/topic without claiming to have read unseen details.",
      "Return ONLY valid JSON matching the exact schema requested, with no markdown code blocks."
    ].join("\n");

    let userInstruction = "";
    if (tool === "exam") {
      const count = Math.max(1, Math.min(40, Number(questionCount) || 10));
      userInstruction = `Create ${count} multiple-choice exam questions (${difficulty} difficulty) based on:\n"""${cleanInput}"""\nReturn JSON: {"questions":[{"q":"...","options":["...","...","...","..."],"answerIndex":0,"explanation":"..."}]}`;
    } else if (tool === "error") {
      const count = Math.max(1, Math.min(20, Number(errorCount) || 5));
      userInstruction = `Create ${count} step-by-step error-detection challenges (${difficulty} difficulty) based on:\n"""${cleanInput}"""\nReturn JSON: {"challenges":[{"title":"...","prompt":"...","steps":["Step 1...","Step 2...","Step 3..."],"wrongIndex":1,"fix":"..."}]}`;
    } else if (tool === "planner") {
      const days = Math.max(1, Math.min(30, Number(studyDays) || 7));
      const hours = Math.max(1, Math.min(12, Number(dailyHours) || 3));
      userInstruction = `Create a structured ${days}-day study plan at ${hours} hours/day (${difficulty} difficulty) based on:\n"""${cleanInput}"""\nReturn JSON: {"overview":"...","plan":[{"day":"...","session1":"...","session2":"...","review":"..."}]}`;
    } else {
      userInstruction = `Act as a detailed, thorough private tutor (${difficulty} difficulty) for:\n"""${cleanInput}"""\nProvide clear step-by-step explanations, rules, and concrete worked examples (using x and y for math).\nReturn JSON: {"summary":"...","sections":[{"title":"...","points":["...","..."]}]}`;
    }

    let lastErrorText = "";

    for (const modelName of modelsToTry) {
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/${encodeURIComponent(
        modelName
      ).replace(/%2F/g, "/")}:generateContent?key=${encodeURIComponent(apiKey)}`;

      try {
        const geminiRes = await fetchWithTimeout(
          endpoint,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              systemInstruction: { parts: [{ text: systemRules }] },
              contents: [{ role: "user", parts: [{ text: userInstruction }] }],
              generationConfig: {
                temperature: 0.65,
                responseMimeType: "application/json"
              }
            })
          },
          15000
        );

        const rawText = await geminiRes.text();
        if (!geminiRes.ok) {
          lastErrorText = `Gemini (${geminiRes.status}) [${modelName}]: ${rawText}`;
          if (geminiRes.status === 404 || geminiRes.status === 400 || geminiRes.status === 429) {
            continue;
          }
          return res.status(geminiRes.status).json({ error: lastErrorText });
        }

        const parsedOuter = JSON.parse(rawText);
        const candidateText = parsedOuter?.candidates?.[0]?.content?.parts?.[0]?.text || "";
        const cleanedJson = candidateText
          .replace(/^```json\s*/i, "")
          .replace(/^```\s*/i, "")
          .replace(/\s*```$/i, "")
          .trim();

        const rawData = JSON.parse(cleanedJson);
        const normalized = normalizeModelOutput(tool, rawData);
        if (!normalized) {
          lastErrorText = "Model output did not match expected structure.";
          continue;
        }

        return res.status(200).json({
          data: normalized,
          modelUsed: modelName,
          linkNotes
        });
      } catch (innerErr) {
        lastErrorText = innerErr?.message || `Failed with ${modelName}`;
        continue;
      }
    }

    return res.status(502).json({ error: lastErrorText || "All Gemini models failed." });
  } catch (err) {
    return res.status(500).json({ error: err?.message || "Server error in generate handler." });
  }
}
