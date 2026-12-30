// Load every listing already present in the housing state databases, so the
// auto search never treats a previously seen offer as new or re-contacts it.
// All statuses count (including closed, dropped, unsuitable, not_contacted).

import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface KnownKeysPaths {
	stateDir?: string;
	ledgerPath?: string;
	applicationsPath?: string;
}

export function stateDir(): string {
	const override = process.env.HOUSING_TOOLSET_HOME?.trim();
	return override ? resolve(override) : join(homedir(), '.local', 'share', 'housing-toolset');
}

function normalizePlatform(platform: string | null | undefined): string {
	return String(platform ?? '')
		.trim()
		.toLowerCase()
		.replace(/[\s_]+/g, '-');
}

export function loadKnownListingKeys(options: KnownKeysPaths = {}): Set<string> {
	const dir = options.stateDir ?? stateDir();
	const paths = [
		options.applicationsPath ?? join(dir, 'applications.sqlite'),
		options.ledgerPath ?? join(dir, 'ledger.sqlite'),
	];
	const keys = new Set<string>();
	const applicationsPath = paths[0];
	const ledgerPath = paths[1];
	if (existsSync(applicationsPath)) {
		const db = new DatabaseSync(applicationsPath, { readOnly: true });
		try {
			for (const row of db.prepare('SELECT platform, listing_id FROM offers').all()) {
				const platform = normalizePlatform(row.platform as string | null);
				const id = String(row.listing_id ?? '').trim();
				if (platform && id) keys.add(`${platform}:${id}`);
			}
		} finally {
			db.close();
		}
	}
	if (existsSync(ledgerPath)) {
		const db = new DatabaseSync(ledgerPath, { readOnly: true });
		try {
			for (const row of db.prepare('SELECT platform, listing_id FROM requests').all()) {
				const platform = normalizePlatform(row.platform as string | null);
				const id = String(row.listing_id ?? '').trim();
				if (platform && id) keys.add(`${platform}:${id}`);
			}
		} finally {
			db.close();
		}
	}
	return keys;
}
