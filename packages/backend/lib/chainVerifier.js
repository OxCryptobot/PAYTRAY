// Receipt-based on-chain verification. The provider is injected (ethers JsonRpcProvider-compatible:
// getTransactionReceipt, getBlock, getBlockNumber) so the logic is testable and chain-agnostic.

const HASH_PATTERN = /^0x[0-9a-fA-F]{64}$/

export class ChainVerifier {
  constructor(provider, { minConfirmations = 3 } = {}) {
    if (!Number.isSafeInteger(minConfirmations) || minConfirmations < 1) {
      throw new TypeError('minConfirmations must be a positive integer')
    }
    this.provider = provider
    this.minConfirmations = minConfirmations
  }

  async verify(txHash, { expectedTo = null, expectedChainId = null } = {}) {
    if (typeof txHash !== 'string' || !HASH_PATTERN.test(txHash)) {
      return { status: 'invalid', reason: 'malformed_hash' }
    }
    if (expectedChainId !== null) {
      const network = await this.provider.getNetwork()
      if (network.chainId !== BigInt(expectedChainId)) {
        return { status: 'mismatch', reason: 'unexpected_chain' }
      }
    }
    const receipt = await this.provider.getTransactionReceipt(txHash)
    if (!receipt) return { status: 'not_found' }
    if (receipt.status === 0) return { status: 'reverted', blockNumber: receipt.blockNumber }
    if (receipt.status !== 1 || !Number.isSafeInteger(receipt.blockNumber) || receipt.blockNumber < 0 ||
        typeof receipt.blockHash !== 'string' || !HASH_PATTERN.test(receipt.blockHash) ||
        typeof receipt.hash !== 'string' || !HASH_PATTERN.test(receipt.hash)) {
      return { status: 'invalid', reason: 'invalid_receipt' }
    }
    if (receipt.hash.toLowerCase() !== txHash.toLowerCase()) {
      return { status: 'mismatch', reason: 'unexpected_transaction' }
    }
    if (expectedTo && String(receipt.to || '').toLowerCase() !== String(expectedTo).toLowerCase()) {
      return { status: 'mismatch', reason: 'unexpected_recipient', blockNumber: receipt.blockNumber }
    }
    const head = await this.provider.getBlockNumber()
    if (!Number.isSafeInteger(head) || head < receipt.blockNumber) {
      return { status: 'invalid', reason: 'invalid_chain_head' }
    }
    const block = await this.provider.getBlock(receipt.blockNumber)
    if (!block || block.number !== receipt.blockNumber ||
        typeof block.hash !== 'string' || !HASH_PATTERN.test(block.hash)) {
      return { status: 'invalid', reason: 'canonical_block_unavailable' }
    }
    if (block.hash.toLowerCase() !== receipt.blockHash.toLowerCase()) {
      return { status: 'mismatch', reason: 'non_canonical_receipt' }
    }
    const confirmations = head - receipt.blockNumber + 1
    return {
      status: confirmations >= this.minConfirmations ? 'confirmed' : 'included',
      blockNumber: receipt.blockNumber,
      blockHash: receipt.blockHash || null,
      confirmations
    }
  }

  async detectReorg(txHash, recordedBlockHash) {
    if (typeof txHash !== 'string' || !HASH_PATTERN.test(txHash) ||
        typeof recordedBlockHash !== 'string' || !HASH_PATTERN.test(recordedBlockHash)) {
      return { reorged: null, reason: 'invalid_recorded_evidence' }
    }
    const receipt = await this.provider.getTransactionReceipt(txHash)
    if (!receipt) return { reorged: true, reason: 'receipt_missing' }
    if (typeof receipt.hash !== 'string' || !HASH_PATTERN.test(receipt.hash) ||
        receipt.hash.toLowerCase() !== txHash.toLowerCase() ||
        typeof receipt.blockHash !== 'string' || !HASH_PATTERN.test(receipt.blockHash) ||
        !Number.isSafeInteger(receipt.blockNumber) || receipt.blockNumber < 0) {
      return { reorged: null, reason: 'invalid_receipt' }
    }
    if (receipt.blockHash.toLowerCase() !== recordedBlockHash.toLowerCase()) {
      return { reorged: true, reason: 'block_hash_changed' }
    }
    const block = await this.provider.getBlock(receipt.blockNumber)
    if (!block || block.number !== receipt.blockNumber ||
        typeof block.hash !== 'string' || !HASH_PATTERN.test(block.hash)) {
      return { reorged: null, reason: 'canonical_block_unavailable' }
    }
    if (block.hash.toLowerCase() !== recordedBlockHash.toLowerCase()) {
      return { reorged: true, reason: 'non_canonical_receipt' }
    }
    return { reorged: false }
  }
}

export default ChainVerifier
