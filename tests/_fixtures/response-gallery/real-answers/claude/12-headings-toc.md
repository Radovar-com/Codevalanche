# Caching Strategies

## Table of Contents

- [Introduction](#introduction)
- [Cache Placement](#cache-placement)
  - [Client-Side Caching](#client-side-caching)
    - [Browser Cache Headers](#browser-cache-headers)
  - [Server-Side Caching](#server-side-caching)
    - [Distributed Caches](#distributed-caches)
- [Write Policies](#write-policies)
  - [Write-Through](#write-through)
    - [Consistency Guarantees](#consistency-guarantees)
  - [Write-Back](#write-back)
    - [Durability Risks](#durability-risks)
- [Eviction Policies](#eviction-policies)
  - [LRU and LFU](#lru-and-lfu)
    - [Choosing Between Them](#choosing-between-them)

## Introduction

Caching stores copies of frequently accessed data in a faster storage layer so later requests can be served without repeating expensive computation or slow I/O. A good caching strategy trades memory and some consistency for lower latency, higher throughput, and less load on origin systems. The right design depends on access patterns, how much staleness is acceptable, and what happens when the cache fails.

## Cache Placement

Where a cache sits in the request path determines who benefits from it, how much latency it removes, and how hard it is to invalidate. Caches can live in the client, at the network edge, in the application process, or in a shared tier, and production systems often combine several layers.

### Client-Side Caching

Client-side caching keeps data on the user's device, either in the browser or in a mobile or desktop application. It removes network round trips entirely, so it gives the biggest latency improvement. The downside is that the server has little control over cached data once it has been delivered.

#### Browser Cache Headers

HTTP headers such as `Cache-Control`, `ETag`, and `Last-Modified` tell browsers and intermediaries how long a response may be reused and how to revalidate it. Directives like `max-age`, `no-cache`, and `immutable` let servers balance freshness against bandwidth. Content-hashed asset filenames allow very long cache lifetimes without the risk of serving stale files.

### Server-Side Caching

Server-side caching stores computed results, database query outputs, or rendered fragments close to the application logic. Because the server owns the cache, it can invalidate entries precisely when the underlying data changes. This gives stronger consistency than client-side caching, although every request still pays the network cost.

#### Distributed Caches

Distributed caches such as Redis or Memcached share cached data across many application instances, which avoids duplicate entries and inconsistent per-node state. They scale horizontally through sharding and can add replication for availability. The extra network hop and the need to handle partial outages add operational complexity.

## Write Policies

Write policies define how updates move between the cache and the backing store. The choice affects write latency, data durability, and how often readers see stale values.

### Write-Through

In a write-through cache, every write goes to the cache and the backing store synchronously before the operation is acknowledged. The cache never holds data the store lacks, which simplifies recovery and reasoning. Each write pays the latency of both layers.

#### Consistency Guarantees

Since both layers are updated together, reads that hit the cache return the latest committed value, as long as nothing else writes to the store directly. If another service modifies the database, the cache can still go stale, so write-through is often paired with TTLs or change-data-capture invalidation.

### Write-Back

A write-back cache acknowledges writes once they reach the cache and flushes them to the backing store asynchronously, often in batches. This greatly reduces write latency and can merge repeated updates to the same key. It suits write-heavy workloads where some delay before persistence is acceptable.

#### Durability Risks

If the cache node fails before dirty entries are flushed, those writes are lost permanently. Mitigations include replicating the cache, using append-only logs, and limiting how long entries may stay dirty. Write-back should be avoided for data where any loss is unacceptable, such as financial transactions.

## Eviction Policies

Caches have limited capacity, so an eviction policy decides which entries to remove when space runs out. A well-chosen policy keeps the hit rate high by keeping the entries most likely to be requested again.

### LRU and LFU

Least Recently Used (LRU) evicts the entry that has gone longest without access, assuming recent use predicts future use. Least Frequently Used (LFU) evicts the entry with the fewest accesses, favoring items that are consistently popular. Both can be implemented in constant time per operation with suitable data structures.

#### Choosing Between Them

LRU adapts quickly to shifting workloads but can be flushed by a single large scan of rarely reused keys. LFU resists scans and protects long-term hot items, but it reacts slowly when popularity changes unless counts decay over time. Hybrid algorithms such as W-TinyLFU or ARC combine recency and frequency and often beat either approach used alone.
