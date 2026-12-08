/** ConsortiumOrderRegistry ABI, checked against the repository contract artifact. */
export const consortiumRegistryAbi = [
  "function anchorOrder(string orderId, string buyer, string supplier, string auditProof)",
  "function publishAudienceView(string orderId, string audience, string payload, string auditProof)",
  "function getCanonicalOrder(string orderId) view returns ((string orderId, string buyer, string supplier, string auditProof, uint256 anchoredAt))",
  "function getAudienceView(string orderId, string audience) view returns ((string audience, string payload, string auditProof, uint256 publishedAt))",
  "event OrderAnchored(string indexed orderId, string buyer, string supplier, string auditProof, uint256 anchoredAt)",
  "event AudienceViewPublished(string indexed orderId, string indexed audience, string auditProof, uint256 publishedAt)",
] as const;
