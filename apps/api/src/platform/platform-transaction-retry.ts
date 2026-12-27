/** Retry only a transaction that PostgreSQL has explicitly rolled back.
 * Never wrap network dispatch or queue delivery in this retry boundary. */
export async function retryTransactionConflict<T>(transaction: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try { return await transaction(); }
    catch (error) {
      if (attempt >= 2 || !error || typeof error !== "object" || !("code" in error) || error.code !== "P2034") throw error;
      await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)));
    }
  }
}
