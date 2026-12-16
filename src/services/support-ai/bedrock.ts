import { AnthropicBedrock } from "@anthropic-ai/bedrock-sdk";
import { SUPPORT_AI } from "../../config.js";

export interface SupportAiClient {
  messages: { parse: AnthropicBedrock["messages"]["parse"] };
}

let client: AnthropicBedrock | null = null;

/** Один клієнт на процес; ліміт Bedrock 10 запитів/хв тримає черга, тут лише 1 ретрай SDK. */
export function supportAiClient(): SupportAiClient {
  client ??= new AnthropicBedrock({ awsRegion: SUPPORT_AI.bedrockRegion, maxRetries: 1 });
  return client;
}
