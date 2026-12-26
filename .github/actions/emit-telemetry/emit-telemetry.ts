import { emitTelemetry } from "../../../src/modules/ci-telemetry/telemetry";

const result = await emitTelemetry(process.env);
process.stderr.write(`${result.message}\n`);
