/**
 * One-time setup: creates the HCS topic the API publishes receipts to.
 *
 *   node --env-file=../../.env src/chain/create-hcs-topic.ts
 *
 * Reads HEDERA_OPERATOR_ID and HEDERA_OPERATOR_KEY from the environment and
 * never prints the key. Hedera testnet only. The topic's submit key is the
 * operator's key, so only this operator can publish to it and a reader can
 * trust that every message came from the API. The admin key is the same
 * key, so the topic can be updated or deleted later. Creating a topic costs
 * a small HBAR fee, paid by the operator. Refuses to run when HCS_TOPIC_ID
 * is already set, so a second run cannot create a duplicate topic by
 * accident.
 */
import { AccountId, Client, PrivateKey, TopicCreateTransaction } from "@hashgraph/sdk";

/**
 * Creates the topic and prints its id.
 *
 * Inputs: none. Reads HEDERA_OPERATOR_ID, HEDERA_OPERATOR_KEY and
 * HCS_TOPIC_ID from the environment.
 *
 * Returns: nothing. Prints the topic id and its HashScan link.
 *
 * Errors:
 *   Error - If HCS_TOPIC_ID is already set, the operator settings are
 *   missing or malformed, or Hedera rejects the transaction. The process
 *   exits 1 and the key is never included in the message.
 */
async function main(): Promise<void> {
  if ((process.env.HCS_TOPIC_ID ?? "").trim().length > 0) {
    throw new Error("HCS_TOPIC_ID is already set; not creating another topic");
  }
  const operatorId = (process.env.HEDERA_OPERATOR_ID ?? "").trim();
  const operatorKeyText = (process.env.HEDERA_OPERATOR_KEY ?? "").trim();
  if (!/^\d+\.\d+\.\d+$/.test(operatorId)) {
    throw new Error("HEDERA_OPERATOR_ID must be a Hedera account id such as 0.0.12345");
  }
  if (operatorKeyText.length === 0) {
    throw new Error("HEDERA_OPERATOR_KEY is not set");
  }

  // Same parsing as createHcsTransport: DER when it starts with 302, a hex
  // ECDSA key (the portal's default) otherwise.
  const operatorKey = operatorKeyText.startsWith("302")
    ? PrivateKey.fromStringDer(operatorKeyText)
    : PrivateKey.fromStringECDSA(operatorKeyText);
  const client = Client.forTestnet().setOperator(AccountId.fromString(operatorId), operatorKey);

  try {
    const response = await new TopicCreateTransaction()
      .setTopicMemo("Payblo settlement receipts (testnet)")
      .setSubmitKey(operatorKey.publicKey)
      .setAdminKey(operatorKey.publicKey)
      .execute(client);
    const receipt = await response.getReceipt(client);
    if (receipt.topicId === null) {
      throw new Error(`Topic creation returned no topic id (transaction ${response.transactionId.toString()})`);
    }
    const topicId = receipt.topicId.toString();
    console.log(`HCS_TOPIC_ID=${topicId}`);
    console.log(`transaction ${response.transactionId.toString()}`);
    console.log(`https://hashscan.io/testnet/topic/${topicId}`);
  } finally {
    client.close();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
  process.exit(1);
});
