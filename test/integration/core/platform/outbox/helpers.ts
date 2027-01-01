import { execFile } from 'node:child_process';
import { randomInt } from 'node:crypto';
import net from 'node:net';
import { promisify } from 'node:util';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';

const run = promisify(execFile);

/**
 * Cổng ứng viên cho Kafka: ngẫu nhiên trong 20000–29999, chưa ai nghe trên máy test. Không xin cổng 0 của hệ điều hành:
 * Docker bind cổng trong network namespace của dockerd (với Docker Desktop là máy ảo Linux), ở đó mỗi kết nối từ test
 * vào cổng đã publish (pool PostgreSQL, Kafka) chiếm một cổng tạm 32768–60999 và giữ thêm 60 s sau khi đóng. Dải ấy
 * trùng dải cổng 0 của Windows, macOS (49152–65535), nên cổng "trống" ở máy test vẫn có thể đang bị giữ ở chỗ Docker
 * bind. Dưới 32768 không hệ điều hành nào tự cấp, nên cổng còn trống cả khi `docker start` bind lại sau `pause()`.
 */
async function candidatePort(): Promise<number> {
  for (;;) {
    const port = randomInt(20_000, 30_000);
    const free = await new Promise<boolean>((resolve) => {
      const server = net.createServer().once('error', () => resolve(false));
      server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
    });
    if (free) return port;
  }
}

export interface TestKafka {
  readonly brokers: string[];
  /** Dừng broker mà giữ container (AC-3), chạy lại thì cùng cổng, cùng dữ liệu. */
  pause(): Promise<void>;
  unpause(): Promise<void>;
  stop(): Promise<void>;
}

/**
 * Kafka riêng cho một file test, cùng ảnh và cấu hình KRaft với deploy/compose.yaml. Cổng host cố định (chọn trước
 * khi chạy) vì broker phải quảng bá đúng địa chỉ máy test, và để `docker stop`/`start` giữ nguyên địa chỉ.
 * `@testcontainers/kafka` chỉ nhận ảnh confluentinc/cp-kafka nên không dùng (plan #38 A10).
 */
export async function startKafka(): Promise<TestKafka> {
  for (let attempt = 1; ; attempt++) {
    const port = await candidatePort();
    try {
      return await startKafkaOn(port);
    } catch (error) {
      // Chỉ Docker biết cổng có trống ở chỗ nó bind hay không: cổng đã có chủ thì thử cổng khác.
      if (attempt === 3 || !/address already in use|port is already allocated/.test(String(error))) throw error;
    }
  }
}

async function startKafkaOn(port: number): Promise<TestKafka> {
  const container: StartedTestContainer = await new GenericContainer('apache/kafka:4.1.0')
    .withExposedPorts({ container: 9092, host: port })
    .withEnvironment({
      KAFKA_NODE_ID: '1',
      KAFKA_PROCESS_ROLES: 'broker,controller',
      KAFKA_LISTENERS: 'PLAINTEXT://:9092,CONTROLLER://:9093',
      KAFKA_ADVERTISED_LISTENERS: `PLAINTEXT://127.0.0.1:${port}`,
      KAFKA_CONTROLLER_LISTENER_NAMES: 'CONTROLLER',
      KAFKA_LISTENER_SECURITY_PROTOCOL_MAP: 'CONTROLLER:PLAINTEXT,PLAINTEXT:PLAINTEXT',
      KAFKA_CONTROLLER_QUORUM_VOTERS: '1@localhost:9093',
      KAFKA_OFFSETS_TOPIC_REPLICATION_FACTOR: '1',
      KAFKA_TRANSACTION_STATE_LOG_REPLICATION_FACTOR: '1',
      KAFKA_TRANSACTION_STATE_LOG_MIN_ISR: '1',
      KAFKA_GROUP_INITIAL_REBALANCE_DELAY_MS: '0',
      KAFKA_NUM_PARTITIONS: '3',
    })
    .withWaitStrategy(Wait.forLogMessage(/Kafka Server started/))
    .withStartupTimeout(110_000)
    .start();
  const id = container.getId();
  return {
    brokers: [`127.0.0.1:${port}`],
    pause: async () => void (await run('docker', ['stop', '-t', '5', id])),
    unpause: async () => void (await run('docker', ['start', id])),
    stop: () => container.stop().then(() => undefined),
  };
}
