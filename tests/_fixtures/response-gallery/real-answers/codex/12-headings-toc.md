# Caching Strategies

## Table of Contents

- [Cache Placement](#cache-placement)
  - [Application Cache](#application-cache)
    - [Cache-Aside Pattern](#cache-aside-pattern)
- [Cache Consistency](#cache-consistency)
  - [Expiration and Invalidation](#expiration-and-invalidation)
    - [Preventing Cache Stampedes](#preventing-cache-stampedes)

## Cache Placement

A cache stores reusable data closer to its consumers, reducing latency and load on the original data source. Common locations include client memory, application servers, distributed stores, and content delivery networks. Choose placement based on access patterns, sharing requirements, and acceptable staleness.

### Application Cache

An application cache holds frequently accessed objects or query results. In-process caches provide fast access but duplicate data across instances; distributed caches share data across instances while adding network overhead and an external dependency.

#### Cache-Aside Pattern

With cache-aside, the application checks the cache before querying the data source. On a miss, it retrieves the data and populates the cache. This approach caches only requested data, but concurrent updates require care to avoid storing stale results.

## Cache Consistency

A caching strategy must define how closely cached values track authoritative data. Write-through updates the cache as part of the write path, while write-behind persists cached updates asynchronously. Write-behind can improve write latency but requires durable buffering and failure recovery.

### Expiration and Invalidation

Time-to-live settings limit how long entries remain cached, while explicit invalidation removes entries when underlying data changes. Combining both provides a fallback for missed invalidations. Capacity-based eviction, such as least recently used, controls memory usage independently of freshness.

#### Preventing Cache Stampedes

A cache stampede occurs when many requests simultaneously reload a missing or expired entry. Coalescing requests allows one loader to serve multiple callers, randomized expiration spreads refresh activity, and stale-while-revalidate serves older data during refresh when temporary staleness is acceptable.