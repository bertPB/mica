/**
 * Authentication and device-pairing frames.
 *
 * Authentication is deliberately a first-message handshake, separate from the
 * request/response command frame. Credentials never appear in URL-shaped data.
 */
import { z } from "zod";

export const DeviceIdentitySchema = z
	.object({
		id: z.string(),
		name: z.string(),
		createdAt: z.number(),
		lastSeenAt: z.number().optional(),
		/** It can offer its machine to agents and do nothing else. */
		pcOnly: z.literal(true).optional(),
	})
	.strict();
export type DeviceIdentity = z.infer<typeof DeviceIdentitySchema>;

export const PairingCodeResultSchema = z
	.object({
		code: z.string(),
		expiresAt: z.number(),
	})
	.strict();
export type PairingCodeResult = z.infer<typeof PairingCodeResultSchema>;

export const DeviceListResultSchema = z
	.object({
		devices: z.array(DeviceIdentitySchema),
		currentDeviceId: z.string().nullable(),
	})
	.strict();
export type DeviceListResult = z.infer<typeof DeviceListResultSchema>;

export const RevokeDeviceResultSchema = z.object({ revoked: z.boolean() }).strict();
export type RevokeDeviceResult = z.infer<typeof RevokeDeviceResultSchema>;

export const ClientAuthenticateFrameSchema = z
	.object({
		kind: z.literal("authenticate"),
		credential: z.string(),
	})
	.strict();
export type ClientAuthenticateFrame = z.infer<typeof ClientAuthenticateFrameSchema>;

export const ClientPairFrameSchema = z
	.object({
		kind: z.literal("pair"),
		code: z.string(),
		deviceName: z.string(),
	})
	.strict();
export type ClientPairFrame = z.infer<typeof ClientPairFrameSchema>;

export const ClientHandshakeFrameSchema = z.discriminatedUnion("kind", [
	ClientAuthenticateFrameSchema,
	ClientPairFrameSchema,
]);
export type ClientHandshakeFrame = z.infer<typeof ClientHandshakeFrameSchema>;

/** Not strict: an older client has to read the version of a newer server, whatever else that says. */
export const ServerHelloFrameSchema = z.object({
	kind: z.literal("hello"),
	protocolVersion: z.number(),
});
export type ServerHelloFrame = z.infer<typeof ServerHelloFrameSchema>;

export const ServerAuthenticatedFrameSchema = z
	.object({
		kind: z.literal("authenticated"),
		device: DeviceIdentitySchema,
	})
	.strict();
export type ServerAuthenticatedFrame = z.infer<typeof ServerAuthenticatedFrameSchema>;

export const ServerPairedFrameSchema = z
	.object({
		kind: z.literal("paired"),
		credential: z.string(),
		device: DeviceIdentitySchema,
	})
	.strict();
export type ServerPairedFrame = z.infer<typeof ServerPairedFrameSchema>;

export const AuthErrorCodeSchema = z.enum([
	"invalid_request",
	"invalid_credential",
	"authentication_timeout",
	"pairing_unavailable",
	"invalid_pairing_code",
]);
export type AuthErrorCode = z.infer<typeof AuthErrorCodeSchema>;

export const ServerAuthErrorFrameSchema = z
	.object({
		kind: z.literal("auth-error"),
		code: AuthErrorCodeSchema,
		message: z.string(),
	})
	.strict();
export type ServerAuthErrorFrame = z.infer<typeof ServerAuthErrorFrameSchema>;
