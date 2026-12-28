// Single entry point for the suite: `npm test` loads this file, which imports
// every test module in dependency order. Keeps the runner invocation to one
// path and makes the ts-node register shim load exactly once.
import './payment-tracker/org-boundary.test';
import './payment-tracker/payment-domain.test';
import './payment-tracker/payment-source.test';
import './payment-tracker/payment-template.test';
import './payment-tracker/payment-proposal.test';
import './payment-tracker/payment-scanner.test';
import './payment-tracker/payment-claim.test';
import './payment-tracker/worker-isolation.test';
import './payment-tracker/payment-ui.test';
import './payment-tracker/payment-worker-config.test';
import './payment-tracker/startup-config.test';
import './close-sell/close-sell-parser.test';
import './close-sell/close-sell-other-status.test';
import './bulk/bulk-report-parser.test';
import './bulk/bulk-template.test';
import './bulk/bulk-other-status.test';
import './groups/closing-group.test';
import './bot/launch-retry.test';
import './outreach/candidate-rules.test';
import './outreach/review-after.test';
import './staff/staff-resolver.test';
import './reports/follower-daily.test';
import './reports/daily-excel.test';
import './reports/bulk-reason-audit.test';
import './reports/bulk-reason-fix.test';
