import { Injectable } from "@nestjs/common";
import { QueueService } from "../common/queue.service";

const RECORD_LOGIN_FAILURE_SCRIPT = `
local count = redis.call("INCR", KEYS[1])
if count == 1 then
  redis.call("PEXPIRE", KEYS[1], ARGV[2])
end
if count >= tonumber(ARGV[1]) then
  redis.call("SET", KEYS[2], "1", "PX", ARGV[3])
  redis.call("DEL", KEYS[1])
  return tonumber(ARGV[3])
end
return 0
`;

const READ_TTL_SCRIPT = `return redis.call("PTTL", KEYS[1])`;

@Injectable()
export class AuthRedisService {
  constructor(private readonly queue: QueueService) {}

  async blockedTtl(key: string) {
    const client = await this.queue.fulfillmentWorkQueue.client;
    client.defineCommand("veriflowReadTtlV1", {
      numberOfKeys: 1,
      lua: READ_TTL_SCRIPT,
      readOnly: true
    });
    return Number(await client.runCommand("veriflowReadTtlV1", [key]));
  }

  async recordLoginFailure(
    failureKey: string,
    blockedKey: string,
    maxAttempts: number,
    windowMs: number,
    blockMs: number
  ) {
    const client = await this.queue.fulfillmentWorkQueue.client;
    client.defineCommand("veriflowRecordLoginFailureV1", {
      numberOfKeys: 2,
      lua: RECORD_LOGIN_FAILURE_SCRIPT
    });
    return Number(await client.runCommand("veriflowRecordLoginFailureV1", [
      failureKey,
      blockedKey,
      String(maxAttempts),
      String(windowMs),
      String(blockMs)
    ]));
  }

  async delete(keys: string[]) {
    if (!keys.length) return;
    const client = await this.queue.fulfillmentWorkQueue.client;
    await client.del(...keys);
  }

  async setWithTtl(key: string, ttlMs: number) {
    const client = await this.queue.fulfillmentWorkQueue.client;
    await client.set(key, "1", { PX: ttlMs });
  }

  async exists(key: string) {
    const client = await this.queue.fulfillmentWorkQueue.client;
    return (await client.get(key)) !== null;
  }
}
