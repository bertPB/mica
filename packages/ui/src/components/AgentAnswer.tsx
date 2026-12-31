import { asYieldFields, fieldsOf, type YieldField } from "../lib/hub-output.ts";
import { Output } from "./Output.tsx";

/**
 * A helper's answer, in the shape it was written in.
 *
 * omp lets a subagent answer with an object rather than prose, and most do. Serialized
 * into a block, that is what you read: braces, quoted keys, and every newline inside a
 * value written out as a literal `\n`, so a three-line summary arrives as one long line
 * of escapes.
 *
 * Used in two places — under a `hub` job row, where the answer arrives as text inside a
 * `<task-result>` envelope, and on a `yield` call, where it is already an object.
 */
function Fields({ fields, depth = 0 }: { fields: readonly YieldField[]; depth?: number }) {
	return (
		<dl
			className={
				depth > 0 ? "agent-answer__fields agent-answer__fields--nested" : "agent-answer__fields"
			}
		>
			{fields.map((field) => (
				<div key={field.key} className="agent-answer__field">
					<dt className="agent-answer__key">{field.key}</dt>
					<dd className="agent-answer__value">
						{field.fields ? <Fields fields={field.fields} depth={depth + 1} /> : null}
						{field.code ? <Output text={field.code} /> : null}
						{field.text ? <p className="agent-answer__text">{field.text}</p> : null}
					</dd>
				</div>
			))}
		</dl>
	);
}

/** An answer that arrived as text, which may or may not be a serialized object. */
export function AgentAnswerText({ text }: { text: string }) {
	const fields = asYieldFields(text);
	// Prose, a log, a diff: left exactly as it arrived.
	return fields ? <Fields fields={fields} /> : <Output text={text} />;
}

/** An answer that is already a value, as on a `yield` call's arguments. */
export function AgentAnswerValue({ value }: { value: unknown }) {
	const fields = fieldsOf(value);
	if (fields) return <Fields fields={fields} />;
	return <Output text={typeof value === "string" ? value : JSON.stringify(value, null, 2)} />;
}
