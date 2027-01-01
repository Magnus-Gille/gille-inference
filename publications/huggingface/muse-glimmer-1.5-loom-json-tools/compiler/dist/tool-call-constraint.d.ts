import { type Constraint, type JsonValue } from "./json-constraint.js";
/** The bytes that stand for the tokens <tool_call> and </tool_call>. */
export declare const CALL_OPEN_BYTE = 255;
export declare const CALL_CLOSE_BYTE = 254;
/** The bytes that stand for the ATEM 1.5 tokens <|start|>, <|message|>, and <|eom|>. */
export declare const ATEM_START_BYTE = 255;
export declare const ATEM_MESSAGE_BYTE = 254;
export declare const ATEM_EOM_BYTE = 253;
export type ToolCallSyntax = "qwen4" | "atem15";
export interface FunctionTool {
    name: string;
    parameters?: JsonValue;
    strict?: boolean;
}
export interface ToolChoice {
    tools: readonly FunctionTool[];
    /** Whether more calls may follow the first. */
    parallel: boolean;
    /** Wire spelling of the forced tool call; defaults to "qwen4". */
    syntax?: ToolCallSyntax;
}
/** Throws UnsupportedSchemaError when the call, or the schema of a strict tool, cannot be enforced. */
export declare function compileToolChoice(choice: ToolChoice): Constraint;
