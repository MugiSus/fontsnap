import type { DimensionalityReducer, Point2D } from '../interfaces.ts';

/**
 * Modular PCA dimensionality reducer using covariance matrix + power iteration.
 * Supports both general k-dimensional reduction (`reduce`) and 2D projection (`project`).
 */
export class PCAReducer implements DimensionalityReducer {
  readonly name = 'pca-2d';

  /**
   * Reduces N x D features to N x targetDims principal components.
   */
  reduce(features: readonly number[][], targetDims: number): number[][] {
    const n = features.length;
    if (n === 0) return [];
    const d = features[0].length;
    const k = Math.max(1, Math.min(targetDims, d));

    const mean = new Float64Array(d);
    for (let i = 0; i < n; i++) {
      const row = features[i];
      for (let j = 0; j < d; j++) mean[j] += row[j];
    }
    for (let j = 0; j < d; j++) mean[j] /= n;

    const centered: Float64Array[] = Array.from({ length: n });
    for (let i = 0; i < n; i++) {
      const c = new Float64Array(d);
      const row = features[i];
      for (let j = 0; j < d; j++) c[j] = row[j] - mean[j];
      centered[i] = c;
    }

    // Use dual Gram matrix (N x N) when D > N for speed, otherwise D x D covariance
    const components: Float64Array[] = [];

    if (d <= n) {
      const cov = new Float64Array(d * d);
      for (let i = 0; i < n; i++) {
        const c = centered[i];
        for (let a = 0; a < d; a++) {
          const ca = c[a];
          const off = a * d;
          for (let b = a; b < d; b++) cov[off + b] += ca * c[b];
        }
      }
      const denom = Math.max(1, n - 1);
      for (let a = 0; a < d; a++) {
        for (let b = a; b < d; b++) {
          const val = cov[a * d + b] / denom;
          cov[a * d + b] = val;
          cov[b * d + a] = val;
        }
      }

      const mat = new Float64Array(cov);
      for (let c = 0; c < k; c++) {
        const v = this.powerIteration(mat, d, 50, c);
        const lambda = this.rayleighQuotient(mat, v, d);
        components.push(v);
        for (let a = 0; a < d; a++) {
          const off = a * d;
          const va = lambda * v[a];
          for (let b = 0; b < d; b++) mat[off + b] -= va * v[b];
        }
      }

      const out: number[][] = Array.from({ length: n });
      for (let i = 0; i < n; i++) {
        const c = centered[i];
        const row = Array.from<number>({ length: k });
        for (let comp = 0; comp < k; comp++) {
          const v = components[comp];
          let sum = 0;
          for (let j = 0; j < d; j++) sum += c[j] * v[j];
          row[comp] = sum;
        }
        out[i] = row;
      }
      return out;
    }

    // Dual PCA (N x N Gram matrix) when feature dimensionality > sample count
    const gram = new Float64Array(n * n);
    for (let a = 0; a < n; a++) {
      const ca = centered[a];
      const off = a * n;
      for (let b = a; b < n; b++) {
        const cb = centered[b];
        let dot = 0;
        for (let j = 0; j < d; j++) dot += ca[j] * cb[j];
        gram[off + b] = dot;
        gram[b * n + a] = dot;
      }
    }

    const mat = new Float64Array(gram);
    const scores: Float64Array[] = [];
    for (let c = 0; c < k; c++) {
      const u = this.powerIteration(mat, n, 50, c);
      const lambda = Math.max(0, this.rayleighQuotient(mat, u, n));
      const scale = Math.sqrt(lambda);
      const score = new Float64Array(n);
      for (let i = 0; i < n; i++) score[i] = u[i] * scale;
      scores.push(score);

      for (let a = 0; a < n; a++) {
        const off = a * n;
        const ua = lambda * u[a];
        for (let b = 0; b < n; b++) mat[off + b] -= ua * u[b];
      }
    }

    const out: number[][] = Array.from({ length: n });
    for (let i = 0; i < n; i++) {
      const row = Array.from<number>({ length: k });
      for (let comp = 0; comp < k; comp++) row[comp] = scores[comp][i];
      out[i] = row;
    }
    return out;
  }

  project(features: readonly number[][]): Point2D[] {
    const n = features.length;
    if (n === 0) return [];
    const reduced = this.reduce(features, 2);

    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;

    for (let i = 0; i < n; i++) {
      const x = reduced[i][0] ?? 0;
      const y = reduced[i][1] ?? 0;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }

    const spanX = maxX - minX || 1;
    const spanY = maxY - minY || 1;
    return reduced.map((r) => ({
      x: ((r[0] ?? 0) - minX) / spanX,
      y: ((r[1] ?? 0) - minY) / spanY,
    }));
  }

  private powerIteration(
    mat: Float64Array,
    dim: number,
    iters: number,
    seedOffset: number,
  ): Float64Array {
    const v = new Float64Array(dim);
    for (let i = 0; i < dim; i++) {
      v[i] = Math.sin((i + 1) * 1.6180339 + seedOffset * 2.71828) + 0.1;
    }
    this.normalize(v);

    const next = new Float64Array(dim);
    for (let it = 0; it < iters; it++) {
      for (let a = 0; a < dim; a++) {
        let sum = 0;
        const off = a * dim;
        for (let b = 0; b < dim; b++) sum += mat[off + b] * v[b];
        next[a] = sum;
      }
      this.normalize(next);
      v.set(next);
    }
    return v;
  }

  private rayleighQuotient(
    mat: Float64Array,
    v: Float64Array,
    dim: number,
  ): number {
    let num = 0;
    for (let a = 0; a < dim; a++) {
      let sum = 0;
      const off = a * dim;
      for (let b = 0; b < dim; b++) sum += mat[off + b] * v[b];
      num += v[a] * sum;
    }
    return num;
  }

  private normalize(v: Float64Array): void {
    let norm = 0;
    for (let i = 0; i < v.length; i++) norm += v[i] * v[i];
    norm = Math.sqrt(norm) || 1;
    for (let i = 0; i < v.length; i++) v[i] /= norm;
  }
}
