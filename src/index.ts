/**
 * What `@jive-sh/jive` exports to other packages: the text jive-daemon signs for a program (`SignAsMachine`), so a
 * program's service that verifies those signatures can test its own copy of the text against this one.
 */
export { programSignedMessage } from "./modules/extension-daemon/protocol";
