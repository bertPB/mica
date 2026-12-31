/**
 * How hard a model thinks before it answers.
 *
 * Its own module because both `sessions.ts` and `plan.ts` need it, and `sessions.ts`
 * already reads the plan state. Declaring it in either one would make the two import
 * each other, and a cycle here does not fail to compile. It fails at run time, when
 * one of the two schemas is still undefined as the other is being built.
 *
 * A subset of base Pi's own `ThinkingLevel`. `off`, `minimal` and `inherit` are
 * deliberately not here: no session in this product should run without thinking, at a
 * token of it, or deferring the choice to something else. A value outside this list
 * arriving from base Pi or an old session file is read as `medium` at the boundary
 * rather than failing the session.
 */
import { z } from "zod";

export const ThinkingLevelSchema = z.enum(["low", "medium", "high", "xhigh", "max"]);
export type ThinkingLevel = z.infer<typeof ThinkingLevelSchema>;
