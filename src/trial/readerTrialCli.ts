/**
 * readerTrialCli — run-directly entry of the reader trial (`node dist/trial/readerTrialCli.js ...`). Never
 * imported by a test; the run is ./readerTrial. process.exit, because genericScraper keeps its own handles open.
 */
import { runReaderTrial } from './readerTrial.js';

void runReaderTrial(process.argv.slice(2)).then(code => process.exit(code), () => process.exit(3));
