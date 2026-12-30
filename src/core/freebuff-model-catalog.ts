// Read the live Freebuff model catalog (availability is dynamic: paid-plan
// models and future-opening models are not usable right now).
//
// The catalog request uses the local Freebuff CLI credentials for this read
// only. Never log, return, or persist the token; the returned model names and
// keys are public catalog data.

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface FreebuffCatalogModel {
	/** Compiled catalog key (`m-...`), used for stable selection/exclusion. */
	key: string;
	/** Display name accepted by `freebuff --model`. */
	name: string;
	/** True when the model is currently usable on the free catalog. */
	available: boolean;
	lockedLabel: string | null;
}

const DEFAULT_CATALOG_URL = 'https://www.codebuff.com/api/v1/freebuff/models';

function asRecord(value: unknown): Record<string, unknown> | null {
	return value && typeof value === 'object' && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

export function parseFreebuffCatalogBody(body: unknown, now = Date.now()): FreebuffCatalogModel[] {
	const root = asRecord(body);
	if (!root || !Array.isArray(root.rows)) {
		throw new Error('freebuff catalog response has no rows');
	}
	const issuedAt = typeof root.issuedAt === 'number' ? root.issuedAt : now;
	const models: FreebuffCatalogModel[] = [];
	const seen = new Set<string>();
	for (const raw of root.rows) {
		const row = asRecord(raw);
		if (!row) continue;
		const key = typeof row.key === 'string' ? row.key.trim() : '';
		const name = typeof row.displayName === 'string' ? row.displayName.trim() : '';
		if (!key || !name || seen.has(key)) continue;
		if (typeof row.opensAt === 'number' && row.opensAt > issuedAt) continue;
		seen.add(key);
		const available = row.access === 'open';
		const lockedLabel = !available && typeof row.lockedLabel === 'string' && row.lockedLabel.trim()
			? row.lockedLabel.trim()
			: !available ? 'Unavailable' : null;
		models.push({ key, name, available, lockedLabel });
	}
	if (models.length === 0) throw new Error('freebuff catalog response has no models');
	return models;
}

function readAuthToken(credentialsPath: string): string | null {
	try {
		const parsed: unknown = JSON.parse(readFileSync(credentialsPath, 'utf8'));
		const root = asRecord(parsed);
		if (!root) return null;
		const profile = asRecord(root.default) ?? root;
		return typeof profile.authToken === 'string' && profile.authToken.trim()
			? profile.authToken.trim()
			: null;
	} catch {
		return null;
	}
}

export interface FetchFreebuffCatalogOptions {
	/** Defaults to `~/.config/manicode/credentials.json`. */
	credentialsPath?: string;
	catalogUrl?: string;
	fetchImpl?: typeof fetch;
	now?: number;
	timeoutMs?: number;
}

export async function fetchFreebuffModelCatalog(
	options: FetchFreebuffCatalogOptions = {},
): Promise<FreebuffCatalogModel[]> {
	const credentialsPath =
		options.credentialsPath ?? join(homedir(), '.config', 'manicode', 'credentials.json');
	const token = readAuthToken(credentialsPath);
	if (!token) throw new Error('Freebuff credentials not found; log in with the Freebuff CLI first');
	const fetchImpl = options.fetchImpl ?? fetch;
	const response = await fetchImpl(options.catalogUrl ?? DEFAULT_CATALOG_URL, {
		headers: {
			Authorization: `Bearer ${token}`,
			'x-freebuff-catalog-protocol': '1',
			'x-freebuff-client': 'cli',
		},
		signal: AbortSignal.timeout(options.timeoutMs ?? 6000),
	});
	if (!response.ok) throw new Error(`freebuff catalog HTTP ${response.status}`);
	return parseFreebuffCatalogBody(await response.json(), options.now);
}
