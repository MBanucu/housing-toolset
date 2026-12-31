#!/usr/bin/env node
// Live housing auto search CLI (read-only; never drafts, sends or signs).
//
// Usage:
//   node src/auto-search-cli.ts [--json] [--out report.json]
//     [--binary <freebuff-binary>] [--backend herdr|tmux] [--herdr-path <path>]
//     [--min-models 2] [--probe-timeout-ms 60000]
//     [--filter-timeout-ms 240000]

import { writeFileSync } from 'node:fs';
import { runLiveHousingAutoSearch } from './core/housing-live-search.ts';
import type { LiveSessionBackend } from './core/freebuff-live-session.ts';

function parseArgs(argv: string[]): {
	json: boolean;
	out: string | null;
	binaryPath?: string;
	backend?: LiveSessionBackend;
	herdrPath?: string;
	minModels?: number;
	probeTimeoutMs?: number;
	filterTimeoutMs?: number;
} {
	const options: ReturnType<typeof parseArgs> = { json: false, out: null };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === '--json') options.json = true;
		else if (arg === '--out') options.out = argv[++i] ?? null;
		else if (arg === '--binary') options.binaryPath = argv[++i];
		else if (arg === '--backend') {
			const value = argv[++i];
			if (value !== 'tmux' && value !== 'herdr') throw new Error(`unknown backend: ${value ?? ''}`);
			options.backend = value;
		}
		else if (arg === '--herdr-path') options.herdrPath = argv[++i];
		else if (arg === '--min-models') options.minModels = Number(argv[++i]);
		else if (arg === '--probe-timeout-ms') options.probeTimeoutMs = Number(argv[++i]);
		else if (arg === '--filter-timeout-ms') options.filterTimeoutMs = Number(argv[++i]);
		else if (arg === '--help' || arg === '-h') {
			console.log('Usage: node src/auto-search-cli.ts [--json] [--out report.json] [--binary <path>] [--backend herdr|tmux] [--herdr-path <path>] (default backend: herdr)');
			process.exit(0);
		} else {
			throw new Error(`unknown argument: ${arg}`);
		}
	}
	return options;
}

const options = parseArgs(process.argv.slice(2));
const report = await runLiveHousingAutoSearch({
	binaryPath: options.binaryPath,
	backend: options.backend,
	herdrPath: options.herdrPath,
	minModels: options.minModels,
	probeTimeoutMs: options.probeTimeoutMs,
	filterTimeoutMs: options.filterTimeoutMs,
});
if (options.out) writeFileSync(options.out, JSON.stringify(report, null, 2));

if (options.json) {
	console.log(JSON.stringify(report, null, 2));
} else {
	const names = new Map(report.catalog.map((model) => [model.key, model.name]));
	console.log('Search sources:');
	for (const source of report.sourceResults) {
		console.log(`  ${source.ok ? 'OK ' : 'ERR'} ${source.platform}: ${source.ok ? `${source.cards} cards` : source.error}`);
	}
	console.log(`Hard filter: ${report.accepted} accepted, ${report.rejected.length} rejected, ${report.newCandidates.length} new candidates`);
	for (const candidate of report.newCandidates) {
		console.log(`  - [${candidate.platform}:${candidate.listingId}] ${candidate.title} | ${candidate.bruttokaltEur ?? '?'} EUR | ${candidate.sizeSqm ?? '?'} m² | ${candidate.listingUrl}`);
	}
	console.log(`Catalog: ${report.catalog.filter((model) => model.available).length} available / ${report.catalog.length} total`);
	console.log(`Filter models selected: ${report.selection.selected.map((key) => names.get(key) ?? key).join(', ') || '(none)'}`);
	for (const skipped of report.selection.skipped) {
		console.log(`  skipped ${names.get(skipped.modelId) ?? skipped.modelId}: ${skipped.reason}`);
	}
	if (!report.selection.enough) console.log('NOT ENOUGH FILTER MODELS - model filter incomplete or skipped');
	for (const detail of report.detailResults) {
		if (!detail.detail.ok) console.log(`Detail failed for ${detail.candidate.listingId}: ${detail.detail.error}`);
	}
	for (const run of report.filterRuns) {
		console.log(`Model filter ${run.model.name}: ${run.ok ? 'completed' : `FAILED: ${run.error}`}`);
	}
	if (report.merge) {
		const titles = new Map(report.newCandidates.map((candidate) => [candidate.listingId, candidate.title]));
		console.log('Merged result:');
		for (const decision of report.merge.decisions) {
			console.log(`  ${decision.passed ? 'PASS   ' : 'FLAGGED'} [${decision.listingId}] ${titles.get(decision.listingId) ?? ''}`);
			for (const flag of decision.flags) console.log(`      - flag: ${flag}`);
			for (const question of decision.questions) console.log(`      ? ${question}`);
		}
	}
}
