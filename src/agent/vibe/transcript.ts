import type { ImageContent, Message, TextContent, Tool } from "@earendil-works/pi-ai";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";

/**
 * Prompt composition for one-shot vibe runs (design D2). A RESUMED session's
 * `-p` is the new user input only — the CLI replays its own history, and the
 * LH record stays the persisted authority. A FRESH session's `-p` composes
 * the whole LearnHarness record (first vibe turn of a chat, model-switch
 * rotation, dead-session recovery), so a rotation never loses the
 * conversation. Labels twin claude-code's replay idiom; images cannot ride
 * argv and are noted, not sent.
 */
function textOf(content: string | (TextContent | ImageContent)[]): string {
	if (typeof content === "string") return content;
	return content.map((block) => (block.type === "text" ? block.text : "[image omitted]")).join("\n");
}

function labelled(label: string, content: string | (TextContent | ImageContent)[]): string {
	return `[${label}]\n${textOf(content)}`;
}

function replayLines(message: Message): string[] {
	switch (message.role) {
		case "system":
			return [];

		case "user":
			return [labelled("user", message.content)];

		case "assistant":
			return message.content.flatMap((block) => {
				if (block.type === "text") return [`[assistant]\n${block.text}`];
				if (block.type === "toolCall") return [`[tool call ${block.name}] ${JSON.stringify(block.arguments)}`];
				return [];
			});

		case "toolResult": {
			const label = message.isError ? `tool result ${message.toolName} error` : `tool result ${message.toolName}`;
			return [labelled(label, message.content)];
		}
	}
}

/** The new input alone. The trailing run of user messages is the input (a
 * steer merged with its input stays one prompt). A trailing tool-result
 * batch whose owning run died before the results were delivered (a hold
 * that timed out, a restart) rides the prompt labelled: the CLI's own
 * history never saw those answers, and a resume must not lose them. */
export function newInputPrompt(messages: Message[]): string {
	const conversation = messages.filter((message) => message.role !== "system");
	const parts: string[] = [];

	let end = conversation.length;
	let start = end;
	while (start > 0 && conversation[start - 1]?.role === "toolResult") start--;
	if (start < end && conversation[start - 1]?.role === "assistant") {
		parts.push(...conversation.slice(start, end).flatMap(replayLines));
		end = start;
	}

	const trailing: string[] = [];
	while (end > 0 && conversation[end - 1]?.role === "user") {
		trailing.unshift(textOf((conversation[end - 1] as Message & { role: "user" }).content));
		end--;
	}
	parts.push(...trailing);
	if (parts.length > 0) return parts.join("\n\n");

	// The transcript did not end on user input or a deliverable result batch
	// (for example a retry after a failed turn): the last message's text is
	// the honest new input.
	const last = conversation.at(-1);
	return last ? textOf((last as { content: string | (TextContent | ImageContent)[] }).content) : "";
}

export function fullContextPrompt(messages: Message[]): string {
	const conversation = messages.filter((message) => message.role !== "system");
	// A single user message is the input itself, not a replay — every fresh
	// chat turn and one-shot run starts here and needs no labels.
	if (conversation.length === 1 && conversation[0]?.role === "user") {
		return textOf((conversation[0] as Message & { role: "user" }).content);
	}
	return conversation.flatMap(replayLines).join("\n\n");
}

export function toVibePrompt(messages: Message[], mode: "new-input" | "full-context"): string {
	return mode === "new-input" ? newInputPrompt(messages) : fullContextPrompt(messages);
}

export type VibeInput = { systemPrompt: string; tools: Tool[] };

export function toVibeInput(messages: Message[]): VibeInput {
	return {
		systemPrompt: getCurrentSystemPrompt(messages),
		tools: getCurrentTools(messages),
	};
}
