use super::{clip_viewport, FrameTransform};

fn close(actual: (f64, f64), expected: (f64, f64)) {
    assert!(
        (actual.0 - expected.0).abs() < 1e-7,
        "{actual:?} != {expected:?}"
    );
    assert!(
        (actual.1 - expected.1).abs() < 1e-7,
        "{actual:?} != {expected:?}"
    );
}

#[test]
fn frame_content_quad_preserves_css_rotation_scale_and_perspective() {
    // A bounding rectangle would put the center at (190, 165). The projective
    // transform must instead map the center through all four content corners.
    let quad = [100., 50., 300., 100., 260., 280., 80., 240.];
    let transform = FrameTransform::from_quad(&quad, 400., 300.).unwrap();
    for (input, expected) in [
        ((0., 0.), (100., 50.)),
        ((400., 0.), (300., 100.)),
        ((400., 300.), (260., 280.)),
        ((0., 300.), (80., 240.)),
    ] {
        close(transform.point(input).unwrap(), expected);
    }
    let point = transform.point((123., 87.)).unwrap();
    close(
        transform.inverse().unwrap().point(point).unwrap(),
        (123., 87.),
    );
}

#[test]
fn nested_frame_composition_applies_each_session_root_once() {
    let outer =
        FrameTransform::from_quad(&[80., 60., 480., 60., 480., 360., 80., 360.], 800., 600.)
            .unwrap();
    let inner = FrameTransform::from_quad(&[20., 30., 220., 50., 200., 250., 0., 230.], 200., 200.)
        .unwrap();
    let combined = outer.then(inner);
    close(
        combined.point((40., 70.)).unwrap(),
        outer.point(inner.point((40., 70.)).unwrap()).unwrap(),
    );
    close(
        combined
            .inverse()
            .unwrap()
            .point(combined.point((40., 70.)).unwrap())
            .unwrap(),
        (40., 70.),
    );
}

#[test]
fn detached_zero_sized_or_nonfinite_geometry_is_not_clickable() {
    assert!(FrameTransform::from_quad(&[0.; 8], 300., 200.).is_none());
    assert!(
        FrameTransform::from_quad(&[0., 0., 300., 0., 300., 200., 0., 200.], 0., 200.).is_none()
    );
    assert!(FrameTransform::from_quad(&[f64::NAN; 8], 300., 200.).is_none());
}

#[test]
fn partly_clipped_rotated_frame_keeps_a_visible_click_candidate() {
    let polygon = vec![(-20., 10.), (80., -30.), (120., 70.), (20., 110.)];
    let clipped = clip_viewport(polygon, 100., 80.);
    assert!(clipped.len() >= 3);
    assert!(clipped
        .iter()
        .all(|p| p.0 >= 0. && p.0 <= 100. && p.1 >= 0. && p.1 <= 80.));
    assert!(clip_viewport(vec![(110., 10.), (120., 10.), (120., 20.)], 100., 80.).is_empty());
}
// Pending static regression scenarios, written before the two integration fixes.
#[test]
fn only_main_page_subtree_sessions_are_fetched_not_popup_iframe_sessions() {
    use super::FrameGraph;
    use serde_json::json;
    use std::collections::{HashMap, HashSet};
    let mut graph = FrameGraph::default();
    graph.insert_tree(
        &json!({"frame":{"id":"main"},"childFrames":[{"frame":{"id":"owned","parentId":"main"}}]}),
        "main-session",
        None,
        true,
    );
    let registry = HashMap::from([
        ("owned".into(), "owned-session".into()),
        ("nested".into(), "nested-session".into()),
        ("popup-child".into(), "popup-session".into()),
    ]);
    let mut loaded = HashSet::from(["main-session".into()]);
    assert_eq!(
        graph.pending_sessions(&registry, &loaded, &HashMap::new()),
        vec!["owned-session".to_owned()]
    );
    loaded.insert("owned-session".into());
    graph.insert_tree(&json!({"frame":{"id":"owned"},"childFrames":[{"frame":{"id":"nested","parentId":"owned"}}]}),"owned-session",Some("main"),true);
    assert_eq!(
        graph.pending_sessions(&registry, &loaded, &HashMap::new()),
        vec!["nested-session".to_owned()]
    );
}
#[test]
fn trusted_point_is_only_the_main_viewport_bounding_rectangle_and_rounded_center() {
    use super::trusted_bounds_point;
    assert_eq!(
        trusted_bounds_point(
            &[(100., 100.), (140., 90.), (150., 150.), (90., 160.)],
            800.,
            600.
        )
        .unwrap(),
        Some((120., 125.))
    );
    assert!(trusted_bounds_point(
        &[(-1., 10.), (10., 10.), (10., 20.), (-1., 20.)],
        800.,
        600.
    )
    .is_err());
    // A small iframe viewport or an occluding element is not an input to the
    // source trusted-point guard and must not silently create a new refusal.
    assert_eq!(
        trusted_bounds_point(
            &[(100., 180.), (160., 180.), (160., 210.), (100., 210.)],
            800.,
            600.
        )
        .unwrap(),
        Some((130., 195.))
    );
}

#[test]
fn omitted_remote_frames_are_admitted_only_through_an_already_owned_parent_session() {
    use super::FrameGraph;
    use serde_json::json;
    use std::collections::{HashMap, HashSet};
    let mut graph = FrameGraph::default();
    graph.insert_tree(&json!({"frame":{"id":"main"}}), "main-session", None, true);
    let registry = HashMap::from([
        ("owned-missing".into(), "owned-session".into()),
        ("nested-missing".into(), "nested-session".into()),
        ("foreign-popup-child".into(), "foreign-session".into()),
    ]);
    let parents = HashMap::from([
        ("owned-missing".into(), "main-session".into()),
        ("nested-missing".into(), "owned-session".into()),
        ("foreign-popup-child".into(), "popup-session".into()),
    ]);
    let mut loaded = HashSet::from(["main-session".into()]);
    assert_eq!(
        graph.pending_sessions(&registry, &loaded, &parents),
        vec!["owned-session".to_owned()]
    );
    loaded.insert("owned-session".into());
    graph.insert_tree(
        &json!({"frame":{"id":"owned-missing","parentId":"main"}}),
        "owned-session",
        None,
        true,
    );
    assert_eq!(
        graph.pending_sessions(&registry, &loaded, &parents),
        vec!["nested-session".to_owned()]
    );
}
