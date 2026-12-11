import Foundation

/// Myers' greedy O((N+M)·D) difference algorithm over two arrays of integers
/// (interned lines), with a cap on D, the edit distance: the number of old
/// elements removed plus new elements added in a shortest edit script. Pure
/// and Foundation-only; used by `PageDiff`.
///
/// The cost is bounded by the amount of difference, not by the input size:
///
/// - Time: at most `maxDistance + 1` rounds; round d visits d + 1 diagonals, so
///   the diagonal steps number at most about `maxDistance² / 2`, plus the
///   matching-run (snake) scans, which in practice add about N + M per round
///   that holds a long match and are never more than (N + M) per diagonal
///   visited.
/// - Memory: the edit script is recovered from a trace that keeps, for each
///   round d, the furthest-reaching x of its d + 1 diagonals as `Int32`. That
///   is (D + 1)(D + 2) / 2 values at most: 4 bytes × that, about 8 MB at the
///   cap (`maxEditDistance`). No full-frontier copy per round is made.
enum MyersDiff {

    /// The default cap on the edit distance. Past it `changes` gives up and
    /// the caller reports the whole middle as removed and added. Trace memory
    /// at the cap: (2,000 + 1)(2,000 + 2) / 2 × 4 bytes ≈ 8 MB.
    static let maxEditDistance = 2_000

    /// Marks a diagonal whose furthest point would lie outside the grid.
    private static let outside = -(1 << 30)

    /// The indices of the elements of `old` that a shortest edit script
    /// removes and of the elements of `new` it adds, each in descending order,
    /// or nil when the edit distance is over `maxDistance`. Of the shortest
    /// scripts, the one Myers' forward search finds first is the one returned.
    static func changes(
        old: [Int], new: [Int], maxDistance: Int = maxEditDistance
    ) -> (removed: [Int], added: [Int])? {
        if old.isEmpty { return ([], Array((0..<new.count).reversed())) }
        if new.isEmpty { return (Array((0..<old.count).reversed()), []) }
        let limit = min(old.count + new.count, maxDistance)
        guard limit >= 0 else { return nil }
        let found = old.withUnsafeBufferPointer { a in
            new.withUnsafeBufferPointer { b in search(a, b, limit: limit) }
        }
        guard let (distance, trace) = found else { return nil }
        return recover(trace: trace, distance: distance, oldCount: old.count, newCount: new.count)
    }

    /// The edit distance of `a` and `b` and the trace to recover a script from,
    /// or nil when the distance is over `limit`. Round d's snapshot of the
    /// furthest-reaching x per diagonal k = -d, -d + 2, …, d is the d + 1
    /// entries starting at d(d + 1) / 2 in the trace. Diagonals whose point
    /// would lie outside the grid hold `outside`, so they never win.
    private static func search(
        _ a: UnsafeBufferPointer<Int>, _ b: UnsafeBufferPointer<Int>, limit: Int
    ) -> (distance: Int, trace: [Int32])? {
        let n = a.count
        let m = b.count
        let offset = limit + 1
        var furthest = [Int](repeating: 0, count: 2 * limit + 3)
        // The most the trace can hold, reserved at once (never copied as it
        // grows): the untouched part of the allocation is never paged in.
        var trace: [Int32] = []
        trace.reserveCapacity((limit + 1) * (limit + 2) / 2)
        for d in 0...limit {
            var k = -d
            while k <= d {
                let down = k == -d || (k != d && furthest[offset + k - 1] < furthest[offset + k + 1])
                var x = down ? furthest[offset + k + 1] : furthest[offset + k - 1] + 1
                var y = x - k
                if x < 0 || x > n || y > m {
                    furthest[offset + k] = outside
                    k += 2
                    continue
                }
                while x < n, y < m, a[x] == b[y] {
                    x += 1
                    y += 1
                }
                furthest[offset + k] = x
                if x == n, y == m { return (d, trace) }
                k += 2
            }
            for diagonal in stride(from: -d, through: d, by: 2) {
                trace.append(Int32(furthest[offset + diagonal]))
            }
        }
        return nil
    }

    /// Walk the trace back from (oldCount, newCount) to (0, 0), one round per
    /// edit: a step down on the grid adds `new[y]`, a step right removes
    /// `old[x]`.
    private static func recover(
        trace: [Int32], distance: Int, oldCount: Int, newCount: Int
    ) -> (removed: [Int], added: [Int]) {
        var removed: [Int] = []
        var added: [Int] = []
        var x = oldCount
        var y = newCount
        var d = distance
        while d > 0 {
            let k = x - y
            let base = (d - 1) * d / 2
            // The furthest x on diagonal `diagonal` after round d - 1.
            func previous(_ diagonal: Int) -> Int { Int(trace[base + (diagonal + d - 1) / 2]) }
            let down = k == -d || (k != d && previous(k - 1) < previous(k + 1))
            let previousX = previous(down ? k + 1 : k - 1)
            let previousY = previousX - (down ? k + 1 : k - 1)
            if down { added.append(previousY) } else { removed.append(previousX) }
            x = previousX
            y = previousY
            d -= 1
        }
        return (removed, added)
    }
}
