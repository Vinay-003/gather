import { createGateway } from "./gateway.js";
import { verifyAccessToken } from "./security/auth.js";

export { createGateway } from "./gateway.js";
export { WaitingRoom } from "./durable-objects/waiting-room.js";

export default {
  fetch: createGateway({ forward: (request) => fetch(request), verify: verifyAccessToken }),
};
