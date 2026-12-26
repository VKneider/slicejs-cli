/**
 * Zero-dependency SARIF 2.1.0 formatter for GitHub Code Scanning, PR annotations,
 * and static analysis consumers.
 */

const SARIF_SCHEMA = 'https://json.schemastore.org/sarif-2.1.0.json';

function toSarifLevel(severity) {
  if (severity === 'error') return 'error';
  if (severity === 'info' || severity === 'note') return 'note';
  return 'warning';
}

function normalizeUri(filePath) {
  if (!filePath) return 'src/sliceConfig.json';
  return String(filePath).replace(/\\/g, '/').replace(/^\.\//, '');
}

/**
 * Converts unified Slice CLI diagnostic findings + catalog metadata into a
 * SARIF 2.1.0 JSON string.
 */
export function formatSarif({
  toolName = 'slice-doctor',
  version = '0.0.0',
  findings = [],
  rules = []
} = {}) {
  const ruleByCode = new Map();
  for (const rule of rules) {
    if (rule?.code) ruleByCode.set(rule.code, rule);
  }

  const emittedRuleIds = new Set();
  for (const finding of findings) {
    if (finding?.code) emittedRuleIds.add(finding.code);
  }

  const driverRules = [];
  for (const code of [...emittedRuleIds].sort()) {
    const meta = ruleByCode.get(code);
    const entry = {
      id: code,
      shortDescription: {
        text: meta?.summary || code
      },
      defaultConfiguration: {
        level: toSarifLevel(meta?.severity || 'warning')
      },
      properties: {
        category: meta?.category || 'general',
        blocksBuild: Boolean(meta?.blocksBuild),
        fixable: meta?.fixable || false
      }
    };
    if (meta?.why) {
      entry.fullDescription = { text: meta.why };
      entry.help = {
        text: meta.good
          ? `${meta.why}\n\nRecommended pattern:\n${meta.good}`
          : meta.why
      };
    }
    driverRules.push(entry);
  }

  const results = findings.map((finding) => {
    const line = Number.isInteger(finding.line) && finding.line >= 1 ? finding.line : 1;
    const messageText = finding.fix
      ? `${finding.message} Fix: ${finding.fix}`
      : String(finding.message || finding.code || 'Diagnostic issue');

    const result = {
      ruleId: finding.code || 'doctor.issue',
      level: toSarifLevel(finding.severity),
      message: { text: messageText },
      locations: [
        {
          physicalLocation: {
            artifactLocation: { uri: normalizeUri(finding.file) },
            region: { startLine: line }
          }
        }
      ],
      properties: {
        ...(finding.component ? { component: finding.component } : {}),
        ...(finding.prop ? { prop: finding.prop } : {}),
        ...(finding.fix ? { fix: finding.fix } : {})
      }
    };
    return result;
  });

  const log = {
    $schema: SARIF_SCHEMA,
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: toolName,
            version: String(version),
            informationUri: 'https://slicejs.dev',
            rules: driverRules
          }
        },
        results
      }
    ]
  };

  return JSON.stringify(log, null, 2);
}
