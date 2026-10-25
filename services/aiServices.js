import { openai } from "../backend/lib/openai.js";

export async function generateMessage(prompt) {
  const completion = await openai.chat.completions.create({
    model: "gpt-5.6-luna",
    messages: [{ role: "user", content: prompt }],
    reasoning_effort: "none",
  });

  return completion.choices[0].message.content;
}
