using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;
using System.Windows;
using System.Windows.Automation;

namespace InstallerBench {
    public static class P16Ui {
        private static readonly Condition Text = new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Text);
        private static readonly Condition Link = new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Hyperlink);

        public sealed class LinkCandidate {
            public string Name;
            public ControlType Type;
            public bool Enabled;
            public bool Offscreen;
            public AutomationElement Element;
        }

        public static AutomationElement FindLink(IntPtr window, string paneId, string title, string marker) {
            try {
                var match = SelectLink(paneId, title, marker, scope => ReadLinks(AutomationElement.FromHandle(window), scope));
                return match == null ? null : match.Element;
            } catch (ElementNotAvailableException) { return null; }
              catch (InvalidOperationException) { return null; }
              catch (COMException) { return null; }
        }

        private static LinkCandidate[] ReadLinks(AutomationElement root, string paneId) {
            if (!String.IsNullOrEmpty(paneId))
                root = root.FindFirst(TreeScope.Descendants, new PropertyCondition(AutomationElement.AutomationIdProperty, paneId));
            if (root == null) return new LinkCandidate[0];
            var results = new List<LinkCandidate>();
            foreach (AutomationElement item in root.FindAll(TreeScope.Descendants, Link)) {
                var info = item.Current;
                results.Add(new LinkCandidate { Name = info.Name, Type = info.ControlType,
                    Enabled = info.IsEnabled, Offscreen = info.IsOffscreen, Element = item });
            }
            return results.ToArray();
        }

        public static LinkCandidate SelectLink(string paneId, string title, string marker, Func<string, LinkCandidate[]> read) {
            var titlePattern = new Regex(@"(?:^|\s)" + Regex.Escape(title) + @"(?:\s|$)");
            LinkCandidate match = null;
            foreach (var item in read(paneId)) {
                if (item.Type != ControlType.Hyperlink || !item.Enabled || item.Offscreen || !titlePattern.IsMatch(item.Name)
                    || (!String.IsNullOrEmpty(marker) && item.Name.IndexOf(marker, StringComparison.Ordinal) < 0)) continue;
                if (match != null) return null;
                match = item;
            }
            return match;
        }

        private static AutomationElement ScrollAncestor(AutomationElement node) {
            for (var parent = TreeWalker.RawViewWalker.GetParent(node); parent != null; parent = TreeWalker.RawViewWalker.GetParent(parent)) {
                object pattern;
                if (parent.TryGetCurrentPattern(ScrollPattern.Pattern, out pattern) && ((ScrollPattern)pattern).Current.VerticallyScrollable)
                    return parent;
            }
            return null;
        }

        public static bool InViewport(Rect viewport, Rect box) {
            return !viewport.IsEmpty && !box.IsEmpty && box.Width > 5 && box.Height > 5 && viewport.Contains(box);
        }

        public static string[] ReadPromptGroups(IntPtr window, string exactPrompt) {
            if (window == IntPtr.Zero) return null;
            try {
                var root = AutomationElement.FromHandle(window);
                var matches = root.FindAll(TreeScope.Descendants, new AndCondition(Text,
                    new PropertyCondition(AutomationElement.NameProperty, exactPrompt)));
                var groups = new List<string>();
                foreach (AutomationElement match in matches) {
                    for (var parent = TreeWalker.RawViewWalker.GetParent(match); parent != null; parent = TreeWalker.RawViewWalker.GetParent(parent)) {
                        var info = parent.Current;
                        if (info.ControlType != ControlType.Group || String.IsNullOrEmpty(info.AutomationId) ||
                            info.AutomationId.IndexOf("--transcript-message-", StringComparison.Ordinal) < 0) continue;
                        groups.Add(info.AutomationId);
                        break;
                    }
                }
                return groups.ToArray();
            } catch (ElementNotAvailableException) { return null; }
              catch (InvalidOperationException) { return null; }
              catch (COMException) { return null; }
        }

        public sealed class Marker {
            public bool Resident;
            public Rect Box = Rect.Empty;
            public double? Offset;
        }

        public sealed class Transcript {
            public Rect Viewport;
            public Dictionary<string, Marker> Markers = new Dictionary<string, Marker>(StringComparer.Ordinal);
        }

        public static Transcript ReadTranscript(IntPtr window, string[] markers) {
            try {
                var root = AutomationElement.FromHandle(window);
                AutomationElement scroller = null;
                foreach (var marker in markers) {
                    var anchor = root.FindFirst(TreeScope.Descendants, new AndCondition(Text,
                        new PropertyCondition(AutomationElement.NameProperty, marker)));
                    if (anchor != null && (scroller = ScrollAncestor(anchor)) != null) break;
                }
                if (scroller == null) return null;
                var viewport = Rect.Intersect(scroller.Current.BoundingRectangle, root.Current.BoundingRectangle);
                if (viewport.IsEmpty || viewport.Width <= 5 || viewport.Height <= 5) return null;
                var snapshot = new Transcript { Viewport = viewport };
                foreach (var marker in markers) snapshot.Markers.Add(marker, new Marker());
                // Off-screen and clipped text must participate in the residency check.
                foreach (AutomationElement item in scroller.FindAll(TreeScope.Descendants, Text)) {
                    var info = item.Current;
                    foreach (var marker in markers) {
                        if (info.Name.IndexOf(marker, StringComparison.Ordinal) < 0) continue;
                        var sample = snapshot.Markers[marker];
                        sample.Resident = true;
                        if (info.Name == marker && !info.IsOffscreen && InViewport(viewport, info.BoundingRectangle)) {
                            sample.Box = info.BoundingRectangle;
                            sample.Offset = info.BoundingRectangle.Top - viewport.Top;
                        }
                    }
                }
                return snapshot;
            } catch (ElementNotAvailableException) { return null; }
              catch (InvalidOperationException) { return null; }
              catch (COMException) { return null; }
        }
    }
}
