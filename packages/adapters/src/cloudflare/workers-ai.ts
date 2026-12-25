import type { AdaptersEnv, AiPort, AiRunInput } from "../index";

/** Used when a call names no model. */
export const DEFAULT_AI_MODEL = "@cf/google/gemma-4-26b-a4b-it";

interface TextGenerationInput {
  messages: AiRunInput["messages"];
  max_tokens?: number;
  temperature?: number;
}

/** Chat-completions models answer with `choices`, older text-generation models with `response`. */
interface TextGenerationOutput {
  choices?: { message?: { content?: string | null } }[];
  response?: string;
}

interface TextGenerationBinding {
  run(model: string, input: TextGenerationInput): Promise<TextGenerationOutput>;
}

export function createWorkersAi(env: AdaptersEnv): AiPort {
  const ai = env.AI as TextGenerationBinding;
  return {
    driver: "workers-ai",
    enabled: true,
    async run({ messages, model = DEFAULT_AI_MODEL, maxTokens, temperature }) {
      const input: TextGenerationInput = { messages };
      // The one spelling that both model families accept.
      if (maxTokens !== undefined) input.max_tokens = maxTokens;
      if (temperature !== undefined) input.temperature = temperature;
      const out = await ai.run(model, input);
      return { text: out.choices?.[0]?.message?.content ?? out.response ?? "", model, units: 1 };
    },
  };
}
